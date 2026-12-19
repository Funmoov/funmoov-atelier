/*
 * Funmoov — Adaptateur Bluetooth natif (Capacitor).
 * Rend `navigator.bluetooth` (Web Bluetooth) disponible dans l'app native
 * en s'appuyant sur le plugin natif @capacitor-community/bluetooth-le.
 * Sur le web (navigateur réel), ce fichier ne fait RIEN : le vrai Web Bluetooth
 * du navigateur est conservé intact.
 *
 * Bundlé par esbuild (format IIFE) -> www/ble-shim.js
 */
import { BleClient, numbersToDataView } from '@capacitor-community/bluetooth-le';

(function () {
  "use strict";
  var Cap = window.Capacitor;
  var isNative = !!(Cap && typeof Cap.isNativePlatform === 'function' && Cap.isNativePlatform());
  if (!isNative) return; // navigateur web : on garde le vrai Web Bluetooth

  var norm = function (u) { return String(u).toLowerCase(); };

  function toDataView(data) {
    if (data instanceof DataView) return data;
    if (data instanceof ArrayBuffer) return new DataView(data);
    if (ArrayBuffer.isView(data)) return new DataView(data.buffer, data.byteOffset, data.byteLength);
    return numbersToDataView(Array.from(data));
  }

  // Délai de sécurité : aucune opération BLE native ne doit pouvoir bloquer
  // le verrou de l'app indéfiniment. Si elle ne répond pas à temps -> rejet,
  // le verrou se libère et l'app reste réactive.
  function withTimeout(p, ms, label) {
    return new Promise(function (resolve, reject) {
      var settled = false;
      var to = setTimeout(function () {
        if (!settled) { settled = true; reject(new Error('Délai dépassé (' + label + ')')); }
      }, ms);
      Promise.resolve(p).then(
        function (v) { if (!settled) { settled = true; clearTimeout(to); resolve(v); } },
        function (e) { if (!settled) { settled = true; clearTimeout(to); reject(e); } }
      );
    });
  }

  // File d'attente GATT : Android n'autorise qu'UNE opération Bluetooth à la
  // fois par connexion. Si deux se chevauchent, l'une est abandonnée en
  // silence (promesse jamais résolue) -> gel. On sérialise donc tout ici :
  // chaque opération attend que la précédente soit terminée. Le timeout sert
  // de filet : une opération bloquée libère la file au bout du délai.
  var _chain = Promise.resolve();
  function serial(label, ms, make) {
    var run = _chain.then(function () { return withTimeout(make(), ms, label); });
    _chain = run.then(function () {}, function () {}); // la file continue quoi qu'il arrive
    return run;
  }

  var initPromise = null;
  function ensureInit() {
    // neverForLocation:false -> scan le plus compatible possible pour découvrir
    // les appareils (certains Android ne renvoient rien autrement).
    if (!initPromise) initPromise = BleClient.initialize({ androidNeverForLocation: false });
    return initPromise;
  }

  // ---- Caractéristique ----
  function Char(deviceId, serviceUuid, info) {
    this._dev = deviceId;
    this._svcUuid = serviceUuid;
    this.service = null;
    this.uuid = norm(info.uuid);
    var p = info.properties || {};
    this.properties = {
      read: !!p.read, write: !!p.write,
      writeWithoutResponse: !!p.writeWithoutResponse,
      notify: !!p.notify, indicate: !!p.indicate,
      broadcast: !!p.broadcast,
      authenticatedSignedWrites: !!p.authenticatedSignedWrites
    };
    this.value = null;
    this._listeners = [];
    this._notifying = false;
  }
  Char.prototype.readValue = function () {
    var self = this;
    if (!this.properties.read) return Promise.reject(new Error('Caractéristique non lisible ' + this.uuid.slice(4, 8)));
    return serial('lecture ' + this.uuid.slice(4, 8), 6000, function () {
      return BleClient.read(self._dev, self._svcUuid, self.uuid);
    }).then(function (dv) { self.value = dv; return dv; });
  };
  Char.prototype.writeValueWithResponse = function (data) {
    var self = this, dv = toDataView(data);
    return serial('écriture ' + this.uuid.slice(4, 8), 6000, function () {
      return BleClient.write(self._dev, self._svcUuid, self.uuid, dv);
    });
  };
  Char.prototype.writeValueWithoutResponse = function (data) {
    var self = this, dv = toDataView(data);
    return serial('écriture ' + this.uuid.slice(4, 8), 6000, function () {
      return BleClient.writeWithoutResponse(self._dev, self._svcUuid, self.uuid, dv);
    });
  };
  Char.prototype.writeValue = function (data) { return this.writeValueWithResponse(data); };
  Char.prototype.startNotifications = function () {
    var self = this;
    if (this._notifying) return Promise.resolve(this);
    return serial('notif ' + this.uuid.slice(4, 8), 6000, function () {
      return BleClient.startNotifications(self._dev, self._svcUuid, self.uuid, function (dv) {
        self.value = dv;
        var ev = { target: self, type: "characteristicvaluechanged" };
        self._listeners.forEach(function (fn) { try { fn(ev); } catch (e) {} });
      });
    }).then(function () { self._notifying = true; return self; });
  };
  Char.prototype.stopNotifications = function () {
    var self = this;
    if (!this._notifying) return Promise.resolve(this);
    return serial('stop notif ' + this.uuid.slice(4, 8), 6000, function () {
      return BleClient.stopNotifications(self._dev, self._svcUuid, self.uuid);
    }).catch(function () {}).then(function () { self._notifying = false; return self; });
  };
  Char.prototype.addEventListener = function (type, fn) {
    if (type === "characteristicvaluechanged") this._listeners.push(fn);
  };
  Char.prototype.removeEventListener = function (type, fn) {
    if (type === "characteristicvaluechanged")
      this._listeners = this._listeners.filter(function (x) { return x !== fn; });
  };

  // ---- Service ----
  function Service(deviceId, info) {
    this._dev = deviceId;
    this.uuid = norm(info.uuid);
    var self = this;
    this._chars = (info.characteristics || []).map(function (ci) {
      var c = new Char(deviceId, self.uuid, ci); c.service = self; return c;
    });
  }
  Service.prototype.getCharacteristic = function (uuid) {
    var u = norm(uuid);
    var c = this._chars.find(function (x) { return x.uuid === u; });
    if (!c) return Promise.reject(new Error("Caractéristique introuvable : " + u));
    return Promise.resolve(c);
  };
  Service.prototype.getCharacteristics = function () { return Promise.resolve(this._chars.slice()); };

  // ---- Serveur GATT ----
  function Server(device) {
    this.device = device;
    this.connected = false;
    this._services = null;
    this._byUuid = {};
  }
  Server.prototype._loadServices = function () {
    var self = this;
    return serial('services', 12000, function () { return BleClient.getServices(self.device.id); }).then(function (svcs) {
      self._services = svcs.map(function (s) { return new Service(self.device.id, s); });
      self._byUuid = {};
      self._services.forEach(function (s) { self._byUuid[s.uuid] = s; });
      return self._services;
    });
  };
  Server.prototype.connect = function () {
    var self = this;
    return ensureInit().then(function () {
      return serial('connexion', 15000, function () {
        return BleClient.connect(self.device.id, function () {
          self.connected = false;
          self.device._onDisconnect();
        });
      });
    }).then(function () {
      self.connected = true;
      return self._loadServices();
    }).then(function () { return self; });
  };
  Server.prototype.getPrimaryService = function (uuid) {
    var self = this, u = norm(uuid);
    var find = function () {
      var s = self._byUuid[u];
      if (!s) return Promise.reject(new Error("Service introuvable : " + u));
      return Promise.resolve(s);
    };
    if (!this._services) return this._loadServices().then(find);
    return find();
  };
  Server.prototype.getPrimaryServices = function () {
    var self = this;
    if (!this._services) return this._loadServices().then(function () { return self._services.slice(); });
    return Promise.resolve(this._services.slice());
  };
  Server.prototype.disconnect = function () {
    this.connected = false;
    BleClient.disconnect(this.device.id).catch(function () {});
  };

  // ---- Appareil ----
  function Device(id, name) {
    this.id = id;
    this.name = name || null;
    this.gatt = new Server(this);
    this._disc = [];
  }
  Device.prototype._onDisconnect = function () {
    var ev = { target: this, type: "gattserverdisconnected" };
    this._disc.forEach(function (fn) { try { fn(ev); } catch (e) {} });
  };
  Device.prototype.addEventListener = function (type, fn) {
    if (type === "gattserverdisconnected") this._disc.push(fn);
  };
  Device.prototype.removeEventListener = function (type, fn) {
    if (type === "gattserverdisconnected")
      this._disc = this._disc.filter(function (x) { return x !== fn; });
  };

  // ---- Sélecteur de vélo (scan maison, liste en direct) ----
  function css(el, s) { el.setAttribute('style', s); }
  // Un VanMoof S3/X3 s'annonce en "ES3-..." ou "EX3-..." (ou contient "moof").
  function isBike(name) { return !!name && (/^e[sx]3/i.test(name) || /moof/i.test(name)); }
  function scanAndPick() {
    return new Promise(function (resolve, reject) {
      var found = {};     // deviceId -> {id,name,rssi}
      var done = false;
      var onlyBikes = true;

      var ov = document.createElement('div');
      css(ov, 'position:fixed;inset:0;z-index:999999;background:rgba(3,10,18,.78);display:flex;align-items:center;justify-content:center;padding:18px;font-family:system-ui,-apple-system,sans-serif;');
      var card = document.createElement('div');
      css(card, 'width:100%;max-width:460px;max-height:82vh;display:flex;flex-direction:column;background:#152a3e;border:1px solid #294056;border-radius:16px;overflow:hidden;color:#e9eff5;box-shadow:0 20px 60px rgba(0,0,0,.5);');
      var head = document.createElement('div');
      css(head, 'padding:16px 18px 6px;font-size:16px;font-weight:700;');
      head.textContent = 'Choisis ton vélo';
      var sub = document.createElement('div');
      css(sub, 'padding:0 18px 12px;font-size:12px;color:#8ca0b4;border-bottom:1px solid #294056;');
      sub.textContent = 'Recherche en cours… réveille le vélo s\'il n\'apparaît pas.';
      var filterBar = document.createElement('div');
      css(filterBar, 'padding:10px 18px 2px;');
      var toggle = document.createElement('button');
      css(toggle, 'padding:6px 12px;border-radius:999px;border:1px solid #294056;background:#1e3a52;color:#edb64b;font-size:12px;font-weight:600;');
      function updateToggle() { toggle.textContent = onlyBikes ? '🚲 Vélos VanMoof — afficher tout' : '📡 Tous les appareils — filtrer les vélos'; }
      toggle.onclick = function () { onlyBikes = !onlyBikes; updateToggle(); render(); };
      updateToggle();
      filterBar.appendChild(toggle);
      var list = document.createElement('div');
      css(list, 'flex:1;overflow-y:auto;padding:8px 10px;min-height:90px;');
      var foot = document.createElement('div');
      css(foot, 'padding:12px 16px;border-top:1px solid #294056;display:flex;justify-content:space-between;gap:10px;');
      var rescan = document.createElement('button');
      rescan.textContent = '↻ Relancer';
      css(rescan, 'padding:9px 16px;border-radius:10px;border:1px solid #294056;background:#1e3a52;color:#e9eff5;font-size:14px;');
      var cancel = document.createElement('button');
      cancel.textContent = 'Annuler';
      css(cancel, 'padding:9px 16px;border-radius:10px;border:1px solid #294056;background:#1e3a52;color:#edb64b;font-size:14px;font-weight:600;');
      foot.appendChild(rescan); foot.appendChild(cancel);
      card.appendChild(head); card.appendChild(sub); card.appendChild(filterBar); card.appendChild(list); card.appendChild(foot);
      ov.appendChild(card); document.body.appendChild(ov);

      var timer = null;
      function stopScan() { try { BleClient.stopLEScan().catch(function () {}); } catch (e) {} if (timer) { clearTimeout(timer); timer = null; } }
      function cleanup() { stopScan(); if (ov.parentNode) ov.parentNode.removeChild(ov); }
      function pick(d) { if (done) return; done = true; cleanup(); resolve(new Device(d.id, d.name)); }
      function abort() { if (done) return; done = true; cleanup(); var e = new Error('Sélection annulée.'); e.name = 'NotFoundError'; reject(e); }
      cancel.onclick = abort;

      function render() {
        var ids = Object.keys(found).sort(function (a, b) { return (found[b].rssi || -999) - (found[a].rssi || -999); });
        if (onlyBikes) ids = ids.filter(function (id) { return isBike(found[id].name); });
        list.innerHTML = '';
        if (!ids.length) {
          var none = document.createElement('div');
          css(none, 'padding:18px;color:#5c768f;font-size:13px;text-align:center;line-height:1.5;');
          none.textContent = onlyBikes
            ? 'Aucun vélo VanMoof détecté… réveille-le, ou touche « afficher tout ».'
            : 'Aucun appareil pour l\'instant…';
          list.appendChild(none); return;
        }
        ids.forEach(function (id) {
          var d = found[id];
          var b = document.createElement('button');
          css(b, 'display:flex;width:100%;align-items:center;justify-content:space-between;gap:10px;padding:12px 14px;margin:5px 0;border-radius:10px;border:1px solid #294056;background:#1e3a52;color:#e9eff5;font-size:14px;text-align:left;cursor:pointer;');
          var nm = document.createElement('span');
          css(nm, 'font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;');
          nm.textContent = d.name || ('(sans nom) ' + id.slice(0, 8));
          var rs = document.createElement('span');
          css(rs, 'font-size:11px;color:#8ca0b4;flex:none;');
          rs.textContent = (d.rssi != null ? d.rssi + ' dBm' : '');
          b.appendChild(nm); b.appendChild(rs);
          b.onclick = function () { pick(d); };
          list.appendChild(b);
        });
      }
      render();

      function startScan() {
        found = {}; render();
        sub.textContent = 'Recherche en cours… réveille le vélo s\'il n\'apparaît pas.';
        stopScan();
        ensureInit().then(function () {
          return BleClient.requestLEScan({ allowDuplicates: false }, function (res) {
            try {
              var dev = res.device || {};
              var id = dev.deviceId; if (!id) return;
              var name = dev.name || res.localName || null;
              var prev = found[id] || {};
              found[id] = { id: id, name: name || prev.name || null, rssi: (res.rssi != null ? res.rssi : prev.rssi) };
              render();
            } catch (e) {}
          });
        }).catch(function (err) {
          if (done) return;
          sub.textContent = 'Erreur de scan : ' + (err && err.message ? err.message : err);
        });
        timer = setTimeout(function () {
          try { BleClient.stopLEScan().catch(function () {}); } catch (e) {}
          sub.textContent = 'Scan terminé. Vélo absent ? réveille-le puis « Relancer ».';
        }, 20000);
      }
      rescan.onclick = startScan;
      startScan();
    });
  }

  function requestDevice(opts) {
    return ensureInit().then(function () { return scanAndPick(); });
  }

  navigator.bluetooth = {
    requestDevice: requestDevice,
    getAvailability: function () { return Promise.resolve(true); }
  };

  console.log("[Funmoov] Bluetooth natif prêt (adaptateur Capacitor + scan maison).");
})();
