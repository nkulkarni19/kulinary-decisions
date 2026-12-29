const L = require("./_lib");

// POST {code, member, name, slot}: join a dinner. "slot" comes from a personal invite link,
// so the person shows up in the right spot on everyone's "who's voting" list.
module.exports = async (req, res) => {
  try {
    if (req.method !== "POST") return L.send(res, 405, { error: "Method not allowed" });
    const b = await L.readBody(req);
    const code = String(b.code || "").toUpperCase().trim();
    if (!L.isCode(code)) return L.send(res, 400, { error: "Dinner codes are 4 letters, like KQRT" });
    if (!L.isId(b.member)) return L.send(res, 400, { error: "Bad member id" });
    const st = await L.loadState(code);
    if (!st) return L.send(res, 404, { error: "No dinner with that code. They expire after 24 hours." });

    const existing = st.members[b.member] ? JSON.parse(st.members[b.member]) : null;
    if (!existing && Object.keys(st.members).length >= 10) return L.send(res, 403, { error: "This dinner is full (10 people max)" });

    const invited = st.s.invited || [];
    const taken = new Set(Object.entries(st.members).filter(([id]) => id !== b.member).map(([, v]) => JSON.parse(v).slot).filter(Boolean));
    let name = L.clean(b.name, 24);
    let slot = existing?.slot || null;
    if (!slot && b.slot) { const s = invited.find((x) => x.id === b.slot && !taken.has(x.id)); if (s) slot = s.id; }
    if (!slot && name) { const s = invited.find((x) => !taken.has(x.id) && x.name.toLowerCase() === name.toLowerCase()); if (s) { slot = s.id; name = s.name; } }
    if (!name) name = invited.find((x) => x.id === slot)?.name || existing?.name || "";
    if (!name) return L.send(res, 400, { error: "Add your name so everyone knows who's voting" });

    if (b.member !== st.s.host || !existing)
      await L.kv.hset(`s:${code}:m`, { [b.member]: JSON.stringify(slot ? { name, slot } : { name }) });
    L.send(res, 200, L.summarize(await L.loadState(code, true), b.member));
  } catch (e) {
    console.error(e);
    L.send(res, 500, { error: e.message || "Server error" });
  }
};
