const L = require("./_lib");

// GET ?code=ABCD&member=xyz: current state (polled by every phone in the dinner)
// POST {member,name,passcode,filters,invite:[names]}: start a dinner (the one Google search per dinner)
// POST {action:"invite", code, member, names:[...]}: add people to an existing dinner
module.exports = async (req, res) => {
  try {
    if (req.method === "GET") {
      const { code, member, full } = L.query(req);
      if (!L.isCode(code)) return L.send(res, 400, { error: "Bad code" });
      const st = await L.loadState(code, full === "1");
      if (!st) return L.send(res, 404, { error: "This dinner has expired (they last 24 hours)" });
      return L.send(res, 200, L.summarize(st, member));
    }

    if (req.method !== "POST") return L.send(res, 405, { error: "Method not allowed" });
    const b = await L.readBody(req);
    if (!L.isId(b.member)) return L.send(res, 400, { error: "Bad member id" });
    const names = (Array.isArray(b.names) ? b.names : Array.isArray(b.invite) ? b.invite : [])
      .map((n) => L.clean(n, 24)).filter(Boolean);

    if (b.action === "invite") {
      if (!L.isCode(b.code)) return L.send(res, 400, { error: "Bad code" });
      const st = await L.loadState(b.code);
      if (!st) return L.send(res, 404, { error: "This dinner has expired" });
      if (!st.members[b.member]) return L.send(res, 403, { error: "Join the dinner first" });
      const invited = st.s.invited || [];
      if (invited.length + names.length > 10) return L.send(res, 400, { error: "That's a lot of people! 10 invites max." });
      for (const n of names) invited.push({ id: L.newSlot(), name: n });
      st.s.invited = invited;
      await L.kv.setJSON("s:" + b.code, st.s);
      return L.send(res, 200, L.summarize(await L.loadState(b.code), b.member));
    }

    // ----- start a dinner -----
    if (L.APP_PASSCODE && String(b.passcode || "").trim().toLowerCase() !== L.APP_PASSCODE.trim().toLowerCase())
      return L.send(res, 401, { error: "That passcode doesn't match. Ask whoever sent you the app." });
    const name = L.clean(b.name, 24) || "Someone";
    const f = b.filters || {};
    const filters = {
      cuisine: L.CUISINES[f.cuisine] ? f.cuisine : "anything",
      drive: L.DRIVE[f.drive] ? String(f.drive) : "15",
      maxPrice: Math.min(Math.max(Number(f.maxPrice) || 4, 1), 4),
      openNow: !!f.openNow,
      sort: L.SORTS.includes(f.sort) ? f.sort : "rating",
      lat: f.lat != null ? Number(f.lat) : null,
      lng: f.lng != null ? Number(f.lng) : null,
      place: L.clean(f.place, 80),
    };
    if (filters.lat == null && !filters.place)
      return L.send(res, 400, { error: "Tap “Use my location” or type a ZIP code first." });

    const found = await L.searchPlaces(filters);
    const reviews = Object.fromEntries(found.map((p) => [p.id, p.reviews5 || []]));
    const places = found.map(({ reviews5, ...p }) => p);
    if (!places.length)
      return L.send(res, 404, { error: "No restaurants matched. Try a longer drive, a different craving, or turn off “Open right now”." });

    let code;
    for (let i = 0; i < 10; i++) {
      code = L.newCode();
      if (!(await L.kv.getJSON("s:" + code))) break;
    }
    const { lat, lng, ...publicFilters } = filters; // don't hand out exact coordinates
    const invited = names.slice(0, 10).map((n) => ({ id: L.newSlot(), name: n }));
    await L.kv.setJSON("s:" + code, { code, host: b.member, filters: publicFilters, places, invited, mock: L.MOCK, createdAt: Date.now() });
    await L.kv.setJSON(`s:${code}:rv`, reviews);
    await L.kv.hset(`s:${code}:m`, { [b.member]: JSON.stringify({ name }) });
    return L.send(res, 200, L.summarize(await L.loadState(code, true), b.member));
  } catch (e) {
    console.error(e);
    L.send(res, 500, { error: e.message || "Server error" });
  }
};
