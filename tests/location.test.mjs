import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseLocation as p } from '../js/location.js';

const ok = (input, lat, lon) => {
  const r = p(input);
  assert.equal(r.ok, true, input + ' -> ' + r.error);
  assert.ok(Math.abs(r.lat - lat) < 1e-4 && Math.abs(r.lon - lon) < 1e-4, `${input} -> ${r.lat},${r.lon}`);
};
const bad = (input, re) => { const r = p(input); assert.equal(r.ok, false, input); if (re) assert.match(r.error, re); };

test('decimal formats', () => {
  ok('32.0853, 34.7818', 32.0853, 34.7818);
  ok('32.0853,34.7818', 32.0853, 34.7818);
  ok('32.0853 34.7818', 32.0853, 34.7818);
  ok('  -33.8688 ,  151.2093 ', -33.8688, 151.2093); // Sydney
  ok('40.7128, -74.0060', 40.7128, -74.006); // New York
  ok('64.1466 -21.9426', 64.1466, -21.9426); // Reykjavik
  ok('33.9N 18.4W', 33.9, -18.4);
  ok('34.6S, 58.4W', -34.6, -58.4); // Buenos Aires
  ok('0, 0', 0, 0);
  ok('90, 180', 90, 180);
});

test('Google Maps links', () => {
  ok('https://www.google.com/maps/@51.5074,-0.1278,15z', 51.5074, -0.1278);
  ok('https://www.google.com/maps/place/Somewhere/@35.6762,139.6503,12z/data=!3m1!4b1!4m6!3m5!1s0x0:0x0!8m2!3d35.6895!4d139.6917', 35.6895, 139.6917);
  ok('https://maps.google.com/?q=48.8566,2.3522', 48.8566, 2.3522);
  ok('https://www.google.com/maps/search/?api=1&query=-1.2921%2C36.8219', -1.2921, 36.8219);
  ok('https://www.google.com/maps?q=19.4326,-99.1332&z=10', 19.4326, -99.1332);
  bad('https://maps.app.goo.gl/AbCdEf123', /מקוצר/);
  bad('https://www.google.com/maps/place/Nowhere', /לא נמצאו/);
});

test('DMS', () => {
  ok('32°05\'07.1"N 34°46\'54.5"E', 32.085306, 34.781806);
  ok('33°52′07″S 151°12′33″E', -33.868611, 151.209167);
  ok('40° 42\' 46" N, 74° 0\' 22" W', 40.712778, -74.006111);
  ok('34°46\'54.5"E 32°05\'07.1"N', 32.085306, 34.781806); // lon first, swapped by hemisphere
  ok('-12.5° 130.8°', -12.5, 130.8);
  bad('32°05\'07"N', /לא שלם/);
});

test('invalid input', () => {
  bad('', /הזן/);
  bad('hello world', /לא מוכר/);
  bad('91, 10', /רוחב/);
  bad('-91, 10', /רוחב/);
  bad('10, 181', /אורך/);
  bad('10, -180.5', /אורך/);
  bad('32.08', /לא מוכר/);
  bad('32.08, 34.78, 12', /לא מוכר/);
});
