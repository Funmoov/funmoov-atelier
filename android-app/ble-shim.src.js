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

  var initPromise = null;
  function ensureInit() {
    if (!initPromise) initPromise = BleClient.initialize({ androidNeverForLocation: true });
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
    return BleClient.read(this._dev, this._svcUuid, this.uuid).then(function (dv) {
      self.value = dv; return dv;
    });
  };
  Char.prototype.writeValueWithResponse = function (data) {
    return BleClient.write(this._dev, this._svcUuid, this.uuid, toDataView(data));
  };
  Char.prototype.writeValueWithoutResponse = function (data) {
    return BleClient.writeWithoutResponse(this._dev, this._svcUuid, this.uuid, toDataView(data));
  };
  Char.prototype.writeValue = function (data) { return this.writeValueWithResponse(data); };
  Char.prototype.startNotifications = function () {
    var self = this;
    if (this._notifying) return Promise.resolve(this);
    return BleClient.startNotifications(this._dev, this._svcUuid, this.uuid, function (dv) {
      self.value = dv;
      var ev = { target: self, type: "characteristicvaluechanged" };
      self._listeners.forEach(function (fn) { try { fn(ev); } catch (e) {} });
    }).then(function () { self._notifying = true; return self; });
  };
  Char.prototype.stopNotifications = function () {
    var self = this;
    if (!this._notifying) return Promise.resolve(this);
    return BleClient.stopNotifications(this._dev, this._svcUuid, this.uuid)
      .catch(function () {}).then(function () { self._notifying = false; return self; });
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
    return BleClient.getServices(this.device.id).then(function (svcs) {
      self._services = svcs.map(function (s) { return new Service(self.device.id, s); });
      self._byUuid = {};
      self._services.forEach(function (s) { self._byUuid[s.uuid] = s; });
      return self._services;
    });
  };
  Server.prototype.connect = function () {
    var self = this;
    return ensureInit().then(function () {
      return BleClient.connect(self.device.id, function () {
        self.connected = false;
        self.device._onDisconnect();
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

  function requestDevice(opts) {
    opts = opts || {};
    return ensureInit().then(function () {
      var req = {};
      if (opts.optionalServices) req.optionalServices = opts.optionalServices.map(norm);
      // On scanne large et on laisse le sélecteur natif choisir : un VanMoof
      // n'annonce pas toujours ses UUID de service, donc filtrer dessus pourrait
      // ne rien montrer. L'utilisateur choisit son vélo par son nom.
      return BleClient.requestDevice(req);
    }).then(function (res) {
      return new Device(res.deviceId, res.name);
    });
  }

  navigator.bluetooth = {
    requestDevice: requestDevice,
    getAvailability: function () { return Promise.resolve(true); }
  };

  console.log("[Funmoov] Bluetooth natif prêt (adaptateur Capacitor).");
})();
