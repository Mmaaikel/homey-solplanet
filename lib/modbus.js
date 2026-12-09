/**
 * Minimal Modbus RTU helpers for the SolPlanet dongle.
 *
 * On V2 dongles Modbus frames are tunnelled through POST fdbg.cgi with a JSON body of
 * { "data": "<hex RTU frame>" }. The reply is JSON with the response frame as hex in "data".
 */

export const FUNCTION_READ_HOLDING = 0x03;
export const FUNCTION_WRITE_SINGLE = 0x06;

/** Holding register addresses are 1-based from 40001 on the wire offset. */
const HOLDING_BASE = 40001;

/** CRC-16/MODBUS (init 0xFFFF, reflected polynomial 0xA001). */
export function crc16( bytes ) {
	let crc = 0xFFFF;
	for( const byte of bytes ) {
		crc ^= byte;
		for( let bit = 0; bit < 8; bit++ ) {
			crc = ( crc & 1 ) ? ( ( crc >> 1 ) ^ 0xA001 ) : ( crc >> 1 );
		}
	}
	return crc & 0xFFFF;
}

function toHex( bytes ) {
	return Buffer.from( bytes ).toString( 'hex' );
}

function withCrc( bytes ) {
	const crc = crc16( bytes );
	// The CRC is appended low byte first
	return [ ...bytes, crc & 0xFF, crc >> 8 ];
}

function holdingOffset( registerAddress ) {
	const offset = registerAddress - HOLDING_BASE;
	if( !Number.isInteger( offset ) || offset < 0 || offset > 0xFFFF ) {
		throw new Error( `Invalid holding register address ${ registerAddress }` );
	}
	return offset;
}

function assertDeviceAddress( deviceAddress ) {
	if( !Number.isInteger( deviceAddress ) || deviceAddress < 0 || deviceAddress > 255 ) {
		throw new Error( `Invalid Modbus device address ${ deviceAddress }` );
	}
}

/** Build a "write single holding register" frame as a lowercase hex string. */
export function buildWriteSingleRegisterFrame( deviceAddress, registerAddress, value ) {
	assertDeviceAddress( deviceAddress );
	if( !Number.isInteger( value ) || value < 0 || value > 0xFFFF ) {
		throw new Error( `Invalid register value ${ value }` );
	}

	const offset = holdingOffset( registerAddress );
	return toHex( withCrc( [
		deviceAddress, FUNCTION_WRITE_SINGLE,
		offset >> 8, offset & 0xFF,
		value >> 8, value & 0xFF,
	] ) );
}

/** Build a "read holding registers" frame as a lowercase hex string. */
export function buildReadHoldingRegistersFrame( deviceAddress, registerAddress, count = 1 ) {
	assertDeviceAddress( deviceAddress );
	if( !Number.isInteger( count ) || count < 1 || count > 125 ) {
		throw new Error( `Invalid register count ${ count }` );
	}

	const offset = holdingOffset( registerAddress );
	return toHex( withCrc( [
		deviceAddress, FUNCTION_READ_HOLDING,
		offset >> 8, offset & 0xFF,
		count >> 8, count & 0xFF,
	] ) );
}

/** Decode a response hex string to bytes, validating length, CRC and exception codes. */
export function parseResponseFrame( hex ) {
	const clean = String( hex ?? '' ).replace( /\s/g, '' );
	if( clean.length < 10 || clean.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test( clean ) ) {
		throw new Error( 'Unexpected Modbus response from the dongle' );
	}

	const bytes = [ ...Buffer.from( clean, 'hex' ) ];
	const body = bytes.slice( 0, -2 );
	const received = bytes[ bytes.length - 2 ] | ( bytes[ bytes.length - 1 ] << 8 );
	if( crc16( body ) !== received ) {
		throw new Error( 'Modbus response failed its CRC check' );
	}

	if( bytes[ 1 ] & 0x80 ) {
		throw new Error( `The inverter rejected the command (Modbus exception 0x${ bytes[ 2 ].toString( 16 ) })` );
	}

	return bytes;
}

/** A successful single-register write is echoed back unchanged. */
export function verifyWriteEcho( requestHex, responseHex ) {
	const bytes = parseResponseFrame( responseHex );
	if( toHex( bytes ) !== String( requestHex ).toLowerCase() ) {
		throw new Error( 'The inverter did not confirm the command' );
	}
}

/** Return the 16-bit register values of a "read holding registers" response. */
export function parseReadRegisters( responseHex, deviceAddress ) {
	const bytes = parseResponseFrame( responseHex );
	if( bytes[ 0 ] !== deviceAddress || bytes[ 1 ] !== FUNCTION_READ_HOLDING ) {
		throw new Error( 'Unexpected Modbus read response from the dongle' );
	}

	const byteCount = bytes[ 2 ];
	if( byteCount % 2 !== 0 || bytes.length !== byteCount + 5 ) {
		throw new Error( 'Malformed Modbus read response from the dongle' );
	}

	const values = [];
	for( let index = 0; index < byteCount; index += 2 ) {
		values.push( ( bytes[ 3 + index ] << 8 ) | bytes[ 4 + index ] );
	}
	return values;
}

export const FUNCTION_WRITE_MULTIPLE = 0x10;

/** Build a "write multiple holding registers" frame as a lowercase hex string. */
export function buildWriteMultipleRegistersFrame( deviceAddress, registerAddress, values ) {
	assertDeviceAddress( deviceAddress );
	if( !Array.isArray( values ) || values.length < 1 || values.length > 123 ) {
		throw new Error( 'Expected between 1 and 123 register values' );
	}
	for( const value of values ) {
		if( !Number.isInteger( value ) || value < 0 || value > 0xFFFF ) {
			throw new Error( `Invalid register value ${ value }` );
		}
	}

	const offset = holdingOffset( registerAddress );
	const quantity = values.length;
	const payload = values.flatMap( value => [ value >> 8, value & 0xFF ] );
	return toHex( withCrc( [
		deviceAddress, FUNCTION_WRITE_MULTIPLE,
		offset >> 8, offset & 0xFF,
		quantity >> 8, quantity & 0xFF,
		payload.length,
		...payload,
	] ) );
}

/** A successful multi-register write is acknowledged with the first six bytes of the request. */
export function verifyWriteMultipleAck( requestHex, responseHex ) {
	const bytes = parseResponseFrame( responseHex );
	const expected = [ ...Buffer.from( String( requestHex ), 'hex' ) ].slice( 0, 6 );
	if( bytes.length !== 8 || !expected.every( ( byte, index ) => bytes[ index ] === byte ) ) {
		throw new Error( 'The dongle did not confirm the command' );
	}
}
