import InverterData from './types/InverterData.js';
import InverterInfo from './types/InverterInfo.js';
import MeterData from './types/MeterData.js';
import MeterInfo from './types/MeterInfo.js';
import BatteryInfo from './types/BatteryInfo.js';
import BatteryData from './types/BatteryData.js';
import {
    buildReadHoldingRegistersFrame,
    buildWriteMultipleRegistersFrame,
    buildWriteSingleRegisterFrame,
    parseReadRegisters,
    verifyWriteEcho,
    verifyWriteMultipleAck,
} from './modbus.js';

// Inverter power switch: Modbus device 3, holding register 40201 (offset 200), U16, 1 = on, 0 = off
const INVERTER_POWER_DEVICE = 3;
const INVERTER_POWER_REGISTER = 40201;

// Battery "more settings": Modbus device 3, U16 holding registers
// 41501 = power (1 = on, 0 = shutdown), 41502 = sleep (0 = sleep enabled, 1 = disabled)
const BATTERY_SETTINGS_DEVICE = 3;
const BATTERY_POWER_REGISTER = 41501;
const BATTERY_SLEEP_REGISTER = 41502;

class SolPlanetApi {

    client;
    name = "SolPlanet"

    /** Delay before reading a battery setting back after writing it */
    readBackDelayMs = 1500;

    constructor( client ) {
        this.client = client;
    }

    async validate() {
        const inverterInfo = await this.getInverterInfo();
        return inverterInfo !== null;
    }

    async getInverterInfo() {
        const url = this.client.createUrl( 2, 'info' );
        const data = await this.client.fetch( url );
        if( data !== null && data?.inv ) {
            return new InverterInfo( data );
        }

        return null;
    }

    async getInverterData() {
        const url = this.client.createUrl( 2, 'data' );
        const data = await this.client.fetch( url );
        if( data !== null && data?.tim && data.tim !== '' && data.tim !== '19700101000011' ) {
             return new InverterData( data );
        }

        return null;
    }

    async getMeterInfo() {
        const url = this.client.createUrl( 3, 'info' );
        const data = await this.client.fetch( url );
        if( data === null || typeof data !== 'object' ) {
            return null;
        }

        return new MeterInfo( data );
    }

    async getMeterData() {
        const url = this.client.createUrl( 3, 'data' );
        const data = await this.client.fetch( url );
        if( data === null || typeof data !== 'object' ) {
            return null;
        }

        return new MeterData( data );
    }

    async modbusExchange( frame ) {
        const response = await this.client.post( 'fdbg.cgi', { data: frame } );
        if( response === null || typeof response !== 'object' || typeof response.data !== 'string' ) {
            throw new Error( 'The dongle did not return a Modbus response. Modbus control needs a V2 dongle.' );
        }
        return response.data;
    }

    /** Read whether the inverter is switched on, or null when it could not be read. */
    async getInverterPower() {
        const frame = buildReadHoldingRegistersFrame( INVERTER_POWER_DEVICE, INVERTER_POWER_REGISTER, 1 );
        const [ value ] = parseReadRegisters( await this.modbusExchange( frame ), INVERTER_POWER_DEVICE );
        if( value === 0xFFFF ) {
            return null;
        }
        return value === 1;
    }

    /** Switch the inverter on or off. Throws unless the inverter confirms the write. */
    async setInverterPower( on ) {
        if( typeof on !== 'boolean' ) {
            throw new Error( 'Expected on to be true or false' );
        }

        const frame = buildWriteSingleRegisterFrame( INVERTER_POWER_DEVICE, INVERTER_POWER_REGISTER, on ? 1 : 0 );
        verifyWriteEcho( frame, await this.modbusExchange( frame ) );
    }

    /** Read the battery power and sleep settings. */
    async getBatterySettings() {
        const frame = buildReadHoldingRegistersFrame( BATTERY_SETTINGS_DEVICE, BATTERY_POWER_REGISTER, 4 );
        const values = parseReadRegisters( await this.modbusExchange( frame ), BATTERY_SETTINGS_DEVICE );
        if( values.length < 4 ) {
            throw new Error( 'The dongle returned incomplete battery settings' );
        }

        return {
            powerOn: values[ 0 ] === 1,
            sleepEnabled: values[ 1 ] === 0,
        };
    }

    async writeBatterySetting( register, value ) {
        const frame = buildWriteMultipleRegistersFrame( BATTERY_SETTINGS_DEVICE, register, [ value ] );
        verifyWriteMultipleAck( frame, await this.modbusExchange( frame ) );
    }

    /** Switch the battery on, or shut it down. Throws unless the dongle confirms the write. */
    async setBatteryPower( on ) {
        if( typeof on !== 'boolean' ) {
            throw new Error( 'Expected on to be true or false' );
        }

        await this.writeBatterySetting( BATTERY_POWER_REGISTER, on ? 1 : 0 );
    }

    /** Enable or disable battery sleep mode. Throws unless the dongle confirms the write. */
    async setBatterySleep( enabled ) {
        if( typeof enabled !== 'boolean' ) {
            throw new Error( 'Expected enabled to be true or false' );
        }

        await this.writeBatterySetting( BATTERY_SLEEP_REGISTER, enabled ? 0 : 1 );
    }

    /** The raw battery info object, or null when no battery is present. */
    async getBatteryInfoRaw() {
        const url = this.client.createUrl( 4, 'info' );
        const data = await this.client.fetch( url );
        if( data !== null && typeof data === 'object' && data?.isn !== "xxx" && data?.battery ) {
            return data;
        }

        return null;
    }

    /**
     * Set the minimum and/or maximum battery state of charge.
     *
     * Reads the current battery configuration, changes only the requested limits, writes the
     * full configuration back and verifies by reading it again. The work mode is never changed;
     * the call fails if the configuration did not apply or the work mode moved.
     */
    async setBatterySocLimits( { socMin, socMax } = {} ) {
        if( socMin === undefined && socMax === undefined ) {
            throw new Error( 'Provide a minimum and/or maximum state of charge' );
        }

        const info = await this.getBatteryInfoRaw();
        if( info === null ) {
            throw new Error( 'No battery was found on this dongle' );
        }

        const next = {
            min: socMin ?? Number( info.discharge_max ),
            max: socMax ?? Number( info.charge_max ),
        };

        if( !Number.isInteger( next.min ) || next.min < 5 || next.min > 100 ) {
            throw new Error( 'The minimum state of charge must be a whole number from 5 to 100' );
        }
        if( !Number.isInteger( next.max ) || next.max < 10 || next.max > 100 ) {
            throw new Error( 'The maximum state of charge must be a whole number from 10 to 100' );
        }
        if( next.min >= next.max ) {
            throw new Error( `The minimum (${ next.min }%) must be lower than the maximum (${ next.max }%)` );
        }

        const serialNumber = this.client.deviceSerialNumber || info.isn;
        await this.client.post( 'setting.cgi', {
            value: {
                type: info.type,
                mod_r: info.mod_r,
                sn: serialNumber,
                discharge_max: next.min,
                charge_max: next.max,
                muf: info.muf,
                mod: info.mod,
                num: info.num,
            },
            device: 4,
            action: 'setbattery',
        } );

        let after = null;
        for( let attempt = 0; attempt < 3; attempt++ ) {
            await new Promise( resolve => setTimeout( resolve, this.readBackDelayMs ) );
            after = await this.getBatteryInfoRaw();

            if( after !== null && Number( after.discharge_max ) === next.min && Number( after.charge_max ) === next.max ) {
                if( after.mod_r !== info.mod_r ) {
                    throw new Error( 'The battery work mode changed unexpectedly. Check the battery settings in the SolPlanet app.' );
                }
                return { socMin: next.min, socMax: next.max };
            }
        }

        throw new Error( 'The battery did not apply the new state of charge limits' );
    }

    async getBatteryInfo() {
        const url = this.client.createUrl( 4, 'info' );
        const data = await this.client.fetch( url );
        if( data !== null && typeof data === 'object' && data?.isn !== "xxx" && data?.battery ) {
            return new BatteryInfo( data );
        }

        return null
    }

    async getBatteryData() {
        const url = this.client.createUrl( 4, 'data' );
        const data = await this.client.fetch( url );
        if( data === null || typeof data !== 'object' ) {
            return null;
        }

        return new BatteryData( data );
    }
}

export default SolPlanetApi
