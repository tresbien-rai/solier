/**
 * Ephemeral Session Location Store Test (TL-03)
 *
 * Covers `js/location-store.js`: manual overrides, XML stripping, pause,
 * device TTL staleness, and browser Geolocation + server resolution flows.
 *
 * Run with: node tests/location-ui.test.js
 */

import assert from 'node:assert/strict';
import {
    DEVICE_LOCATION_TTL_MS,
    getSessionLocationState,
    getActiveClientLocation,
    isDeviceLocationStale,
    setManualLocation,
    pauseLocation,
    requestDeviceLocation,
} from '../js/location-store.js';

function makeMemoryStorage() {
    const map = new Map();
    return {
        getItem: (k) => (map.has(k) ? map.get(k) : null),
        setItem: (k, v) => map.set(k, String(v)),
        removeItem: (k) => map.delete(k),
    };
}

let failures = 0;
async function check(label, fn) {
    try {
        await fn();
        console.log(`   ✓ ${label}`);
    } catch (err) {
        failures++;
        console.log(`   ✗ ${label}\n     ${err.message}`);
    }
}

(async () => {
    console.log('Session Location Store (TL-03)');

    await check('starts off with null active clientLocation', () => {
        const storage = makeMemoryStorage();
        assert.equal(getSessionLocationState(storage).mode, 'off');
        assert.equal(getActiveClientLocation(storage), null);
    });

    await check('setManualLocation sanitizes, persists to sessionStorage, and pauseLocation clears it', () => {
        const storage = makeMemoryStorage();
        const saved = setManualLocation('  Shinjuku, <Tokyo>  ', { nowMs: 1000, storage });
        assert.equal(saved.mode, 'manual');
        assert.equal(saved.label, 'Shinjuku, Tokyo');
        assert.deepEqual(getActiveClientLocation(storage), { label: 'Shinjuku, Tokyo', source: 'manual' });

        pauseLocation({ storage });
        assert.equal(getActiveClientLocation(storage), null);
        assert.equal(getSessionLocationState(storage).mode, 'off');
    });

    await check('requestDeviceLocation resolves coordinates cleanly and checks TTL staleness', async () => {
        const storage = makeMemoryStorage();
        const fakeGeo = {
            getCurrentPosition: (ok) => ok({ coords: { latitude: 49.2827, longitude: -123.1207 } }),
        };
        const fakeResolve = async (lat, lon) => {
            assert.equal(lat, 49.2827);
            assert.equal(lon, -123.1207);
            return { resolved: true, location: { label: 'Vancouver, British Columbia, Canada' } };
        };

        const res = await requestDeviceLocation(fakeResolve, { geolocation: fakeGeo, nowMs: 5000, storage });
        assert.equal(res.ok, true);
        assert.equal(res.state.mode, 'device');
        assert.equal(res.state.label, 'Vancouver, British Columbia, Canada');
        assert.deepEqual(getActiveClientLocation(storage), {
            label: 'Vancouver, British Columbia, Canada',
            source: 'device',
        });

        assert.equal(isDeviceLocationStale(res.state, 5000 + DEVICE_LOCATION_TTL_MS - 1), false);
        assert.equal(isDeviceLocationStale(res.state, 5000 + DEVICE_LOCATION_TTL_MS + 1), true);
    });

    await check('requestDeviceLocation surfaces friendly errors on permission denial or unresolved ocean', async () => {
        const storage = makeMemoryStorage();
        const deniedGeo = {
            getCurrentPosition: (_ok, err) => err({ code: 1 }),
        };
        const denied = await requestDeviceLocation(async () => ({}), { geolocation: deniedGeo, storage });
        assert.equal(denied.ok, false);
        assert.ok(denied.error.toLowerCase().includes('denied'));

        const okGeo = {
            getCurrentPosition: (ok) => ok({ coords: { latitude: -48.8, longitude: -123.3 } }),
        };
        const ocean = await requestDeviceLocation(async () => ({ resolved: false, location: null }), { geolocation: okGeo, storage });
        assert.equal(ocean.ok, false);
        assert.ok(ocean.error.toLowerCase().includes('nearby city'));
    });

    if (failures) {
        console.log(`\n${failures} failed`);
        process.exit(1);
    }
    console.log('\nAll location UI tests passed!');
})();
