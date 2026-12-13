/**
 * Ephemeral Session Location Store (TL-03, docs/design/TIME_LOCATION_AWARENESS_DESIGN.md)
 *
 * Holds the user's current coarse location in `sessionStorage` (cleared when
 * the browser tab closes; never written to SQLite). Supports two explicit
 * sources:
 *   - `'device'`: browser Geolocation -> server offline nearest-city lookup
 *     (`/api/location/resolve`), cached with a 20-minute TTL so chat sends
 *     never block on GPS.
 *   - `'manual'`: user-typed session city/neighborhood (e.g., "Shinjuku, Tokyo")
 *     requiring no GPS permission.
 */

import { t } from './i18n.js';

export const LOCATION_STORAGE_KEY = 'solier:sessionLocation';
export const DEVICE_LOCATION_TTL_MS = 20 * 60 * 1000; // 20 minutes
export const MAX_MANUAL_LOCATION_CHARS = 120;

const DEFAULT_STATE = Object.freeze({
    mode: 'off',
    label: '',
    source: 'manual',
    updatedAt: 0,
});

let memoryFallback = { ...DEFAULT_STATE };
let refreshInFlight = false;

function readStorage(storage) {
    try {
        const s = storage !== undefined ? storage : (typeof sessionStorage !== 'undefined' ? sessionStorage : null);
        if (!s) return { ...memoryFallback };
        const raw = s.getItem(LOCATION_STORAGE_KEY);
        if (!raw) return { ...DEFAULT_STATE };
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') return { ...DEFAULT_STATE };
        const mode = (parsed.mode === 'device' || parsed.mode === 'manual') ? parsed.mode : 'off';
        const label = typeof parsed.label === 'string' ? parsed.label.trim().slice(0, MAX_MANUAL_LOCATION_CHARS) : '';
        if (mode === 'off' || !label) return { ...DEFAULT_STATE };
        return {
            mode,
            label,
            source: mode === 'device' ? 'device' : 'manual',
            updatedAt: Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : 0,
        };
    } catch {
        return { ...memoryFallback };
    }
}

function writeStorage(next, storage) {
    memoryFallback = { ...next };
    try {
        const s = storage !== undefined ? storage : (typeof sessionStorage !== 'undefined' ? sessionStorage : null);
        if (!s) return;
        if (next.mode === 'off') s.removeItem(LOCATION_STORAGE_KEY);
        else s.setItem(LOCATION_STORAGE_KEY, JSON.stringify(next));
    } catch {
        // Storage unavailable (private mode / quota); memoryFallback still works for this tab.
    }
}

/** Read current session location state (`{ mode, label, source, updatedAt }`). */
export function getSessionLocationState(storage) {
    return readStorage(storage);
}

/**
 * Ephemeral payload sent to `/api/chat*` and `/api/chat/preview` when the
 * active persona has Location Awareness enabled. Returns null when paused/off.
 * @returns {{ label: string, source: 'device'|'manual' }|null}
 */
export function getActiveClientLocation(storage) {
    const cur = readStorage(storage);
    if (cur.mode === 'off' || !cur.label) return null;
    return { label: cur.label, source: cur.source };
}

/** True when a device-sourced location is older than the TTL and due for a background refresh. */
export function isDeviceLocationStale(locState, nowMs = Date.now()) {
    if (!locState || locState.mode !== 'device' || !locState.label) return false;
    return !Number.isFinite(locState.updatedAt) || (nowMs - locState.updatedAt) >= DEVICE_LOCATION_TTL_MS;
}

/** Set a user-typed manual session location (e.g., "Shinjuku, Tokyo"). */
export function setManualLocation(rawLabel, { nowMs = Date.now(), storage } = {}) {
    const label = typeof rawLabel === 'string'
        ? rawLabel.replace(/[<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, MAX_MANUAL_LOCATION_CHARS)
        : '';
    if (!label) return null;
    const next = { mode: 'manual', label, source: 'manual', updatedAt: nowMs };
    writeStorage(next, storage);
    return next;
}

/** Pause/clear location sharing for the rest of this session. */
export function pauseLocation({ storage } = {}) {
    const next = { ...DEFAULT_STATE };
    writeStorage(next, storage);
    return next;
}

/** Map browser GeolocationPositionError codes into plain, helpful messages. */
export function describeGeolocationError(err) {
    if (!err) return t('location.errors.readFailed', {}, "Couldn't read device location.");
    if (err.code === 1) return t('location.errors.permissionDenied', {}, 'Location permission was denied. You can still enter a city manually below.');
    if (err.code === 2) return t('location.errors.unavailable', {}, 'Device location is currently unavailable. Try again or enter a city manually.');
    if (err.code === 3) return t('location.errors.timedOut', {}, 'Location request timed out. Try again or enter a city manually.');
    return err.message || t('location.errors.resolveFailed', {}, "Couldn't resolve device location.");
}

/**
 * Request coarse device location via browser Geolocation and resolve it via
 * `resolveFn(lat, lon)` (which calls `POST /api/location/resolve`).
 *
 * @param {(lat: number, lon: number) => Promise<{ resolved: boolean, location: { label: string } | null }>} resolveFn
 * @param {Object} [opts]
 * @returns {Promise<{ ok: boolean, state?: Object, error?: string }>}
 */
export async function requestDeviceLocation(resolveFn, { geolocation, nowMs = Date.now(), storage } = {}) {
    const geo = geolocation !== undefined
        ? geolocation
        : (typeof navigator !== 'undefined' ? navigator.geolocation : null);

    if (!geo || typeof geo.getCurrentPosition !== 'function') {
        return { ok: false, error: t('location.errors.browserUnsupported', {}, "Device location isn't available in this browser. Enter a city manually below.") };
    }

    let coords;
    try {
        const pos = await new Promise((resolve, reject) => {
            geo.getCurrentPosition(resolve, reject, {
                enableHighAccuracy: false,
                timeout: 10000,
                maximumAge: 5 * 60 * 1000,
            });
        });
        coords = pos && pos.coords;
    } catch (err) {
        return { ok: false, error: describeGeolocationError(err) };
    }

    if (!coords || !Number.isFinite(coords.latitude) || !Number.isFinite(coords.longitude)) {
        return { ok: false, error: t('location.errors.accuracyFailed', {}, "Couldn't read your device location. Try again or enter a city manually.") };
    }

    try {
        const res = await resolveFn(coords.latitude, coords.longitude);
        if (!res || !res.resolved || !res.location || !res.location.label) {
            return { ok: false, error: t('location.errors.noNearbyCity', {}, "Couldn't match a nearby city. Enter your location manually below.") };
        }
        const next = {
            mode: 'device',
            label: res.location.label,
            source: 'device',
            updatedAt: nowMs,
        };
        writeStorage(next, storage);
        return { ok: true, state: next };
    } catch (err) {
        return { ok: false, error: err?.message || t('location.errors.resolveFailed', {}, "Couldn't resolve device location.") };
    }
}

/**
 * Non-blocking background refresh when device location has aged past the TTL.
 * Never prompts if location is manual or paused, and never delays chat sends.
 */
export function maybeRefreshStaleDeviceLocation(resolveFn, onUpdated) {
    if (refreshInFlight) return;
    const cur = readStorage();
    if (!isDeviceLocationStale(cur)) return;
    refreshInFlight = true;
    requestDeviceLocation(resolveFn)
        .then((res) => {
            if (res.ok && typeof onUpdated === 'function') onUpdated(res.state);
        })
        .catch(() => { /* best-effort background refresh */ })
        .finally(() => { refreshInFlight = false; });
}
