import type { NextPage } from 'next'
import BmsBench from '../components/BmsBench'
import { Footer } from '../components/Footer'

/**
 * Banc batterie : outil atelier (adaptateur série USB branché sur le BMS).
 * Accessible sur /banc-batterie, indépendant de la connexion Bluetooth au vélo.
 */
const BancBatteriePage: NextPage = () => {
    return (
        <div>
            <BmsBench />
            <Footer />
        </div>
    )
}

export default BancBatteriePage
