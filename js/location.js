// Free-form location input -> {ok, lat, lon} or {ok:false, error}.
// Accepts decimal "lat, lon", Google Maps links (@lat,lon / ?q= / query= / !3d!4d) and DMS.

const SHORT_LINK = /(maps\.app\.goo\.gl|goo\.gl\/maps)/i;

function check(lat, lon) {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return { ok: false, error: 'לא הצלחתי לקרוא את הקואורדינטות' };
  if (lat < -90 || lat > 90) return { ok: false, error: 'קו רוחב חייב להיות בין ‎-90 ל-90' };
  if (lon < -180 || lon > 180) return { ok: false, error: 'קו אורך חייב להיות בין ‎-180 ל-180' };
  return { ok: true, lat: Math.round(lat * 1e6) / 1e6, lon: Math.round(lon * 1e6) / 1e6 };
}

function dmsPart(deg, min, sec, hemi) {
  let v = Math.abs(parseFloat(deg)) + (parseFloat(min || 0) / 60) + (parseFloat(sec || 0) / 3600);
  if (/^-/.test(deg) || /[SW]/i.test(hemi || '')) v = -v;
  return v;
}

export function parseLocation(input) {
  let s = String(input || '').trim();
  if (!s) return { ok: false, error: 'הזן קואורדינטות' };
  if (SHORT_LINK.test(s)) return { ok: false, error: 'קישור מקוצר אי אפשר לפענח בדפדפן. פתח אותו במפות, לחץ על הנקודה והדבק את הקואורדינטות' };

  try { s = decodeURIComponent(s); } catch { /* keep as is */ }

  if (/https?:\/\/|google\.[a-z.]+\/maps|maps\.google/i.test(s)) {
    const pats = [
      /!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/, // place pin, more exact than the viewport
      /[?&](?:q|query|ll|center|destination)=(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)/,
      /@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/,
    ];
    for (const p of pats) { const m = s.match(p); if (m) return check(+m[1], +m[2]); }
    return { ok: false, error: 'בקישור לא נמצאו קואורדינטות. הדבק את המספרים עצמם' };
  }

  // DMS: 32°04'48.5"N 34°46'52"E (also with ’ ” ′ ″ and spaces)
  const dms = /(-?\d+(?:\.\d+)?)\s*[°º]\s*(?:(\d+(?:\.\d+)?)\s*['’′]\s*)?(?:(\d+(?:\.\d+)?)\s*(?:["”″]|''|’’|′′)\s*)?([NSEW])?/gi;
  if (/[°º]/.test(s)) {
    const parts = [...s.matchAll(dms)];
    if (parts.length >= 2) {
      let [a, b] = parts.slice(0, 2).map(m => ({ v: dmsPart(m[1], m[2], m[3], m[4]), h: (m[4] || '').toUpperCase() }));
      if (/[EW]/.test(a.h) && /[NS]/.test(b.h)) [a, b] = [b, a];
      return check(a.v, b.v);
    }
    return { ok: false, error: 'פורמט מעלות/דקות/שניות לא שלם. צריך גם קו רוחב וגם קו אורך' };
  }

  // decimal, optional hemisphere letters: "32.08, 34.78" | "32.08 34.78" | "32.08N 34.78E"
  const dec = s.match(/^\s*(-?\d+(?:\.\d+)?)\s*([NS])?\s*[,;\s]\s*(-?\d+(?:\.\d+)?)\s*([EW])?\s*$/i);
  if (dec) {
    let lat = +dec[1], lon = +dec[3];
    if (/S/i.test(dec[2] || '')) lat = -Math.abs(lat);
    if (/W/i.test(dec[4] || '')) lon = -Math.abs(lon);
    return check(lat, lon);
  }
  return { ok: false, error: 'פורמט לא מוכר. דוגמה: 32.0853, 34.7818' };
}
