// The Steward: runs the player's cities with the orders a player could give, at the same prices.
// It reads the running game's memory and calls the game's own order functions. `game` offers
// u8 u16 i16 u32 i32 w32, alloc(bytes), and call(address, this, ...arguments); tick() may only be
// called while the game is between two updates. Contains no game data. Facts: docs/FINDINGS.md.
"use strict";

globalThis.createSteward = (game) => {
  const { u8, u16, i16, u32, i32, w32, call } = game;
  const MINUTE = 2800; // simulation ticks
  const SECOND = MINUTE / 60;
  const GOODS = ["corn", "meat", "timber", "iron", "food", "wine"];
  const [CORN, MEAT, TIMBER, IRON, FOOD, WINE] = GOODS.keys();
  const GOLD = 9;
  const COURT = 3, ACADEMY = 4, HOUSE = 5, FIELD = 6, STOREHOUSE = 7, MINE = 9, WORKSHOP = 0x13, TREE = 0x1e,
    TEMPLE = 0x20, FARM = 0x22, ARCH = 0x23, CAMP = 0x24, STY = 0x35, LABORER = 0x64, SOLDIER = 0x69, GENERAL = 0x78, WAGON = 0x79;
  const NAMES = { [ACADEMY]: "National Academy", [HOUSE]: "House", [STOREHOUSE]: "Storehouse", [WORKSHOP]: "Workshop", [FARM]: "Farm" };
  const MENU = [0xb, 0xc, 0xd, STOREHOUSE, 0x31, ACADEMY, HOUSE, 8, 0x10, 0x11, 0x12, WORKSHOP, TEMPLE, FARM, 0x3a];
  const BUILDINGS = new Set([COURT, ARCH, ...MENU]);
  const PANELS = new Set([FARM, WORKSHOP]);
  const NO_JOB = 0, FARMING = 1, CHOPPING = 2, MINING = 3, BUILDING = 4, CRAFTING = 5, CARRYING = 9, REPAIRING = 0xb;
  const MAKES = { [CORN]: 5, [MEAT]: 4, [FOOD]: 2, [WINE]: 3 };
  const MOST_LABORERS = 32;
  const POSTS = ["Public Security", "Science", "Sacrifice", "Administrative"];

  let settings = { economy: { on: false }, supply: { on: false }, affairs: { on: false }, reserve: {} };
  let memory; // what the Steward knows about this session; never saved
  let scratch = 0;
  let status = {};
  let idleReason = "";
  const log = [];
  // The player's own choices for each map, kept by the page so that they also hold after a saved game is opened:
  // laborers as [handle, job, makes, when], taxes as [city, rate, when]. One made later than the game that is
  // open has not happened yet, and waits for a later save.
  let choices = {};
  let configured = false;

  const mapNow = () => [u8(0x946ccc), i32(0x8bfd70), i32(0x8bfd6c), me(), u32(0x8b57f5)].join("/");
  function forget(now) {
    memory = { seen: now, thought: 0, began: now, laborers: new Map(), lost: [], models: new Map(), avoid: new Map(), hp: new Map(),
      wagons: new Map(), cities: new Map(), sites: new Map(), posts: [0, 0, 0, 0], held: new Map(), looks: new Map(), country: 0, sciences: null, question: 0, ore: -Infinity, turn: 0 };
    const known = choices[mapNow()] || { laborers: [], taxes: [] };
    const past = (list) => new Map(list.filter((x) => x.at(-1) <= now).map((x) => [x[0], x]));
    memory.yours = { laborers: past(known.laborers), taxes: past(known.taxes) };
    log.length = 0;
  }
  function remember() {
    const map = mapNow();
    const { laborers = [], taxes = [] } = choices[map] || {};
    delete choices[map]; // the map in use goes last
    const kept = { laborers: laborers.filter((x) => x.at(-1) > memory.now), taxes: [...taxes] };
    for (const [h, x] of memory.laborers) if (x.player) kept.laborers.push([h, x.job, x.makes, x.chosen]);
    for (const [i, x] of memory.cities) {
      if (x.yours && !kept.taxes.some(([city, rate, at]) => city === i && rate === x.tax && at === x.chosen)) kept.taxes.push([i, x.tax, x.chosen]);
    }
    kept.taxes = kept.taxes.slice(-40).sort((a, b) => a.at(-1) - b.at(-1));
    choices[map] = kept;
    for (const old of Object.keys(choices).slice(0, -8)) delete choices[old];
  }
  const waits = (what) => memory.held.get(what) > memory.now;
  const hold = (what, minutes) => memory.held.set(what, memory.now + minutes * MINUTE);
  function note(text, now) {
    const minutes = Math.floor((now - memory.began) / SECOND);
    const when = `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")}`;
    const same = log.findIndex((entry, i) => i < 8 && entry.text === text && now - entry.at < MINUTE);
    const times = same < 0 ? 1 : log.splice(same, 1)[0].times + 1;
    log.unshift({ when, text, at: now, times });
    if (log.length > 60) log.pop();
  }

  // ---------------------------------------------------------------- reading

  const HANDLES = 0x753d40;
  const me = () => u32(0x8b57ed);
  const clock = () => u32(0x706779);
  const countryAt = (i) => u32(0x8b78e1 + 4 * i);
  function find(handle) {
    const at = HANDLES + (handle & 0x3fff) * 6;
    const p = handle && u8(at) ? u32(at + 2) : 0;
    return p && u8(at + 1) === handle >> 14 && !(u8(p + 0x13) & 4) ? p : 0;
  }
  const read = (p) => ({ p, h: u16(p + 0x20), type: u16(p + 0x18), model: u16(p + 0x1a), country: u8(p + 0x15), city: u8(p + 0x16),
    area: u8(p + 0x17), hp: u16(p + 0x1c), max: u16(p + 0x1e), x: i32(p + 0x35), y: i32(p + 0x39) });
  function look() {
    const all = { trees: [], mines: [], own: [], others: [] };
    const mine = me();
    for (let i = 1; i < 0x3fff; i++) {
      const at = HANDLES + i * 6;
      if (!u8(at)) continue;
      const p = u32(at + 2);
      if (!p || u16(p + 0x20) !== (i | u8(at + 1) << 14) || u8(p + 0x13) & 4) continue;
      const type = u16(p + 0x18);
      if (type === TREE) all.trees.push(read(p));
      else if (type === MINE) all.mines.push(read(p));
      else if (u8(p + 0x15) === mine) all.own.push(read(p));
      else if (type === SOLDIER || type === GENERAL) all.others.push(read(p));
    }
    return all;
  }
  const finished = (e) => !(u8(e.p + 0x74) & 1);
  const near = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const closest = (from, list, cost = (e) => near(e, from)) => {
    let best = null;
    let least = Infinity;
    for (const e of list) { const c = cost(e); if (c < least) { least = c; best = e; } }
    return best;
  };

  function city(i) {
    const p = u32(0x8b7905 + 4 * i);
    return { i, p, owner: u8(p + 0x1b1), area: u8(p + 0x1b2), morale: u8(p + 0x1b9), tax: u8(p + 0x1ba), room: u16(p + 0x1bf), laborers: u16(p + 0x1c1) };
  }
  const stock = (c, good) => (good === GOLD ? i32(countryAt(c.owner) + 0xf03) : u16(c.p + 0x30f + 2 * good));
  const kept = (good) => Math.max(0, Number(settings.reserve[good === GOLD ? "gold" : GOODS[good]]) || 0);
  // What may be spent now: above the reserve, and not already promised to fields the farmers are about to lay out.
  const free = (c, good) => stock(c, good) - kept(good) - (good === TIMBER ? c.promised || 0 : 0);
  const nameOf = (good) => (good === GOLD ? "gold" : GOODS[good]);
  function price(type) {
    const at = 0x7506c8 + type * 46 + 6;
    const out = [];
    for (let i = 0; i < 4; i++) if (i32(at + 8 * i + 4) > 0 && i32(at + 8 * i) >= 0) out.push([i32(at + 8 * i), i32(at + 8 * i + 4)]);
    return out;
  }
  const missing = (c, cost) => cost.filter(([good, n]) => free(c, good) < n).map(([good, n]) => `${n - free(c, good)} ${nameOf(good)}`);

  // ---------------------------------------------------------------- orders

  const buffer = () => (scratch ||= game.alloc(64));
  const order = (e, code, x = 0, y = 0, data = 0) => call(u32(u32(e.p) + 0x40), e.p, code, x, y, data, 0x100);
  const areaOf = (area) => call(0x403730, 0x771308, area) + 0x6f2;
  function shape(type) {
    let s = memory.models.get(type);
    if (!s) {
      const p = call(0x4b5e50, 0x73dbd0, call(0x4b5ee0, 0x73dbd0, type));
      s = { p, dx: i32(p + 0x5fc) - i32(p + 0x4bc), dy: i32(p + 0x600) - i32(p + 0x4c0), w: i32(p + 0xac), h: i32(p + 0xb0) };
      memory.models.set(type, s);
    }
    return s;
  }
  function ground(area) {
    const a = areaOf(area);
    return { a, w: i32(a + 8), h: i32(a + 12), cells: u32(a + 0x52) };
  }
  const cellAt = (g, x, y) => (x < 0 || y < 0 || x >= g.w || y >= g.h ? 0 : g.cells + (x + y * g.w) * 21);
  const explored = (g, x, y) => { const at = cellAt(g, x, y); return at !== 0 && !(u8(at + 20) & 0x80); };
  // Known, empty ground, with a lane left free around the building so that nobody gets walled in.
  function roomy(g, s, x, y, lane) {
    const left = x + s.dx, top = y + s.dy;
    for (let j = -lane; j < s.h + lane; j++) for (let i = -lane; i < s.w + lane; i++) {
      const at = cellAt(g, left + i, top + j);
      const edge = j < 0 || i < 0 || j >= s.h || i >= s.w;
      if (!at || u16(at + 15) || (!edge && u8(at + 20) & 0x80)) return false;
    }
    return true;
  }
  /** Looks outward from a place, a few candidates per call. Returns a spot, null while still looking, or false. */
  function siteFor(c, type, from, reach, waiting = false) {
    const key = `${c.i}/${type}`;
    let search = memory.sites.get(key);
    if (search?.failed > memory.now) return false;
    if (!search || search.failed) memory.sites.set(key, search = { r: 3, k: 0, lane: 1, x: from.x, y: from.y });
    const g = ground(c.area);
    const s = shape(type);
    const b = buffer();
    const fits = (x, y) => { w32(b, x); w32(b + 4, y); return call(0x49fdc0, 0, g.a, b, s.p, c.area, 0); };
    const barred = (x, y) => memory.avoid.get(`${c.area}/${x}/${y}`) > memory.now
      || c.plots.some((p) => p.type !== type && (p.sure || !search.soft) && !(type === WORKSHOP && p.type === ACADEMY && !c.of(WORKSHOP).length)
        && x + s.dx < p.x + p.w + 1 && p.x < x + s.dx + s.w + 1 && y + s.dy < p.y + p.h + 1 && p.y < y + s.dy + s.h + 1);
    if (search.found) {
      const { x, y } = search.found;
      if (!barred(x, y) && roomy(g, s, x, y, 0)) {
        if (waiting || fits(x, y)) { search.crossed = 0; return search.found; }
        // Someone is walking across it.
        search.crossed ||= memory.now;
        if (memory.now - search.crossed < 10 * SECOND) return null;
      }
      Object.assign(search, { found: null, crossed: 0, r: 3, k: 0, lane: 1 });
    }
    const until = Math.min(performance.now() + 2, memory.until);
    for (; search.r <= reach; search.r++, search.k = 0) {
      const { r } = search;
      const ring = [];
      for (let k = -r; k <= r; k++) ring.push([k, -r], [k, r], [-r, k], [r, k]);
      ring.sort((m, n) => Math.hypot(...m) - Math.hypot(...n));
      while (search.k < ring.length) {
        if (performance.now() > until) return null;
        const [i, j] = ring[search.k++];
        const x = search.x + i, y = search.y + j;
        if (barred(x, y) || !roomy(g, s, x, y, search.lane)) continue;
        if (fits(x, y)) { c.memo.walks.delete(type); return (search.found = { x, y }); }
      }
    }
    if (search.lane) { Object.assign(search, { r: 3, k: 0, lane: 0 }); return null; } // tight spots only when nothing else is left
    // Ground that is only hoped for does not hold up another building for long.
    const refused = c.memo.refused.get(type) || memory.now;
    c.memo.refused.set(type, refused);
    if (!search.soft && memory.now - refused > 1.5 * MINUTE && c.plots.some((p) => !p.sure && p.type !== type)) {
      Object.assign(search, { r: 3, k: 0, lane: 1, soft: true });
      return null;
    }
    search.failed = memory.now + MINUTE;
    return false;
  }
  function build(c, l, type, spot) {
    const b = buffer();
    w32(b + 16, type); w32(b + 20, c.area); w32(b + 24, c.area);
    const done = call(0x433cf0, l.p, spot.x, spot.y, b + 16, 1);
    settle(l);
    return done;
  }

  // -------------------------------------------------------------- laborers

  const jobOf = (p) => ({ job: u8(p + 0x177), state: u8(p + 0x178), target: u16(p + 0x182), makes: u8(p + 0x18f) });
  const loadOf = (p) => { let n = 0; for (let i = 0; i < 6; i++) n += u8(p + 0x17b + i); return n; };
  const selected = (p) => (u8(p + 0x13) & 8) !== 0;
  const walking = (p) => (u8(p + 0x69) & 1) !== 0;
  /** Remember the present job as one the Steward knows about. */
  function settle(l) {
    const r = memory.laborers.get(l.h);
    if (!r) return;
    Object.assign(r, jobOf(l.p), { player: false, touched: -Infinity, moved: memory.now, given: memory.now });
  }
  /**
   * The game does not store who gave an order. But a player has to select a laborer first, so a change
   * while a laborer is selected, or just after, is the player's. Those are left alone until they have
   * been idle for a minute. In a farm's or workshop's own panel the building is selected instead.
   */
  function watch(now) {
    for (const [h, r] of memory.laborers) {
      const p = find(h);
      if (!p) { memory.laborers.delete(h); memory.lost.push({ now, city: r.city }); continue; }
      if (u8(p + 0x15) !== me()) { memory.laborers.delete(h); continue; }
      if (selected(p)) r.touched = now;
      const next = jobOf(p);
      if ([next.target, r.target, u16(p + 0x196)].some((x) => { const at = find(x); return at && PANELS.has(u16(at + 0x18)) && selected(at); })) r.panel = now;
      const inPanel = now - r.panel < 3 * SECOND && (next.makes !== r.makes || (next.job !== r.job && (r.job === FARMING || r.job === CRAFTING)));
      if (inPanel) r.touched = now;
      const recent = now - r.touched < 3 * SECOND;
      // The game itself sends a working laborer on to the next tree or field, and back to work after building. Only a right click makes that an order.
      const onward = (next.job === r.job || r.job === BUILDING || r.job === REPAIRING) && next.makes === r.makes && next.state && (game.sinceOrder?.() ?? Infinity) > 2000;
      const moves = next.job === NO_JOB && walking(p) && (i32(p + 0x35) !== r.x || i32(p + 0x39) !== r.y);
      if (inPanel || (recent && !onward && (next.job !== r.job || next.target !== r.target || next.makes !== r.makes || moves || (!next.state && r.state)))) { r.player = true; r.chosen = now; }
      const x = i32(p + 0x35), y = i32(p + 0x39);
      if (x !== r.x || y !== r.y || next.state !== r.state || next.job !== r.job) r.moved = now;
      Object.assign(r, next, { x, y });
      if (next.state || walking(p)) r.rested = now;
    }
  }
  function meet(l, now) {
    let r = memory.laborers.get(l.h);
    if (!r) {
      r = { ...jobOf(l.p), x: l.x, y: l.y, touched: selected(l.p) ? now : -Infinity, player: false, chosen: 0, panel: -Infinity, city: l.city, rested: now, moved: now, given: -Infinity };
      const [, job, makes, at] = memory.yours.laborers.get(l.h) || [];
      if (at !== undefined && job === r.job && makes === r.makes) Object.assign(r, { player: true, chosen: at });
      memory.laborers.set(l.h, r);
    }
    return r;
  }
  const manual = (l) => u8(l.p + 0x128) === 0;
  const untouched = (l) => !manual(l) && !selected(l.p) && memory.now - l.r.touched > 3 * SECOND;
  // A stopped laborer keeps the name of his last job, so give those a few seconds.
  const idle = (l) => untouched(l) && !walking(l.p) && l.r.state === 0
    && memory.now - Math.max(l.r.rested, l.r.touched) > (l.r.player || l.r.touched > -Infinity ? MINUTE : l.r.job === NO_JOB ? -1 : 5 * SECOND);
  /** May be moved to other work: idle, or on work the Steward gave, with empty hands. */
  const movable = (l) => untouched(l) && !l.r.player && loadOf(l.p) === 0 && memory.now - l.r.given > 20 * SECOND
    && [CHOPPING, MINING, FARMING, CRAFTING].includes(l.r.job);

  function send(l, target) { order(l, 0x14, target.h); settle(l); l.used = true; return l.r.job !== NO_JOB; }
  /** Sets what a farmer or craftsman makes. The seat number is needed for farms. */
  function make(l, place, good) {
    if (place.type === FARM) {
      for (let seat = 0; seat < u8(place.p + 0x90); seat++) if (u16(place.p + 0x91 + 2 * seat) === l.h) call(0x412150, place.p, seat, MAKES[good]);
    } else call(0x44de30, l.p, MAKES[good], 1);
    settle(l);
  }

  // --------------------------------------------------------------- economy

  const WANTED = { [CORN]: 300, [MEAT]: 160, [TIMBER]: 400, [IRON]: 200, [FOOD]: 160, [WINE]: 60 };
  const FAVOURED = { food: [CORN, MEAT, FOOD], timber: [TIMBER], iron: [IRON] };
  const GAIN = 24;

  function survey(c, all) {
    const own = all.own.filter((e) => e.city === c.i && e.area === c.area);
    c.buildings = own.filter((e) => BUILDINGS.has(e.type));
    c.sites = c.buildings.filter((e) => !finished(e));
    c.of = (type) => c.buildings.filter((e) => e.type === type);
    c.ready = (type) => c.of(type).filter(finished);
    c.people = own.filter((e) => e.type === LABORER && e.model === 17);
    const known = memory.laborers.size;
    for (const l of c.people) l.r = meet(l, memory.now);
    const born = memory.laborers.size - known;
    c.arch = c.ready(ARCH)[0];
    c.court = c.ready(COURT)[0];
    c.stores = [...c.ready(STOREHOUSE), ...c.ready(ARCH)];
    c.farms = c.ready(FARM).map((e) => {
      const seats = u8(e.p + 0x90);
      const making = { [CORN]: 0, [MEAT]: 0 };
      for (let i = 0; i < seats; i++) {
        const p = find(u16(e.p + 0x91 + 2 * i));
        if (p) for (const good of [CORN, MEAT]) if (u8(p + 0x18f) === MAKES[good]) making[good]++;
      }
      return { ...e, seats, making, plots: { [CORN]: u8(e.p + 0x7a), [MEAT]: u8(e.p + 0x8f) } };
    });
    c.shops = c.ready(WORKSHOP).map((e) => ({ ...e, seats: u8(e.p + 0x84) }));
    // Every farmer without a field or sty lays one out for 40 timber.
    c.promised = 40 * c.farms.reduce((n, f) => n + Math.max(0, f.making[CORN] - f.plots[CORN]) + Math.max(0, f.making[MEAT] - f.plots[MEAT]), 0);
    // Corn that the present cooks may still fetch before they can be stopped.
    c.cooking = 12 * c.people.filter((l) => l.r.job === CRAFTING).length;
    c.memo = memory.cities.get(c.i);
    if (!c.memo) {
      memory.cities.set(c.i, c.memo = { tax: c.tax, balanced: 0, taxed: 0, plots: new Map(), refused: new Map(), walks: new Map(), born: 0 });
      const [, rate, at] = memory.yours.taxes.get(c.i) || [];
      if (rate === c.tax) Object.assign(c.memo, { yours: true, chosen: at });
    }
    c.memo.born += born;
    return c;
  }

  const makingOf = (l) => {
    const { job, makes } = l.r;
    if (job === CHOPPING) return TIMBER;
    if (job === MINING) return IRON;
    if (job === FARMING) return makes === MAKES[CORN] ? CORN : makes === MAKES[MEAT] ? MEAT : -1;
    if (job === CRAFTING) return makes === MAKES[FOOD] ? FOOD : makes === MAKES[WINE] ? WINE : -1;
    return -1;
  };

  /** Where a good can be made right now, or null. */
  function placeFor(c, all, l, good) {
    const barred = (e) => memory.avoid.get(e.h) > memory.now;
    if (good === CORN || good === MEAT) {
      // Fields cost timber that the first Workshop needs, so begin with few.
      if (!c.shops.length && free(c, TIMBER) < 200 && c.farms.reduce((n, f) => n + f.seats, 0) >= (c.of(WORKSHOP).length || c.people.length > 7 ? 3 : 1)) return null;
      return closest(l, c.farms.filter((f) => f.seats < 5 && !barred(f)
        && (f.plots[good] > f.making[good] || (free(c, TIMBER) >= 40 && f.plots[good] < 5))));
    }
    if (good === FOOD || good === WINE) {
      if (free(c, CORN) < GAIN + 2 * c.cooking || (good === FOOD && stock(c, MEAT) < 10)) return null;
      return closest(l, c.shops.filter((s) => s.seats < 5 && !barred(s)));
    }
    if (!c.stores.length) return null;
    const g = c.ground ||= ground(c.area);
    const busy = new Map();
    for (const o of c.people) if (o.r.job === CHOPPING) busy.set(o.r.target, (busy.get(o.r.target) || 0) + 1);
    const walk = (e) => Math.min(...c.stores.map((s) => near(e, s)));
    return closest(l, (good === TIMBER ? all.trees : all.mines).filter((e) => e.area === c.area && !barred(e) && (busy.get(e.h) || 0) < 2
      && (good === TIMBER ? u8(e.p + 0x69) : u16(e.p + 0x7c)) > 0 && walk(e) < 60 && explored(g, e.x, e.y)), (e) => walk(e) + 0.3 * near(e, l));
  }

  /** How well supplied the city is with each good: 1 is as much as it wants. */
  function supplied(c, all) {
    const eaters = all.own.filter((e) => e.type === SOLDIER || e.type === GENERAL).length / Math.max(1, all.cities);
    const wanted = { ...WANTED };
    const growth = 1 + c.people.length / 24;
    for (const good of [CORN, MEAT, TIMBER, IRON]) wanted[good] *= growth;
    wanted[FOOD] += eaters * 45; // about five minutes
    wanted[WINE] += eaters * 2;
    for (const good of FAVOURED[settings.economy.priority] || []) wanted[good] *= 2;
    for (const [good, n] of c.saving || []) if (good in wanted) wanted[good] = Math.max(wanted[good], n + kept(good) + 100);
    const level = {};
    for (const good of GOODS.keys()) level[good] = Math.max(0, stock(c, good) - kept(good)) / wanted[good];
    for (const [good, n] of c.saving || []) if (good in level && free(c, good) < n) level[good] *= 0.4;
    // Troops eat about nine each minute. Hungry ones lose strength, so an empty larder comes first.
    if (stock(c, FOOD) < eaters * 20) level[FOOD] *= 0.3;
    if (free(c, CORN) < 3 * GAIN) level[CORN] = Math.min(level[CORN], level[FOOD]);
    if (stock(c, MEAT) < GAIN) level[MEAT] = Math.min(level[MEAT], level[FOOD]);
    for (const l of c.people) { const good = makingOf(l); if (good >= 0) level[good] += 2 * GAIN / wanted[good]; }
    return { level, wanted };
  }

  function employ(c, all, l, supply) {
    for (const good of [...GOODS.keys()].sort((a, b) => supply.level[a] - supply.level[b])) {
      const place = placeFor(c, all, l, good);
      if (!place || !send(l, place)) continue;
      if (place.type === FARM) {
        make(l, place, good);
        place.seats++;
        if (++place.making[good] > place.plots[good]) c.promised += 40;
      } else if (place.type === WORKSHOP) { make(l, place, good); place.seats++; }
      supply.level[good] += 2 * GAIN / supply.wanted[good];
      return good;
    }
    return -1;
  }

  /** Someone for a building job: idle first, else the nearest gatherer with empty hands. */
  function helper(c, at) {
    const ready = c.people.filter((l) => !l.used);
    return closest(at, ready.filter(idle)) || closest(at, ready.filter((l) => movable(l) && (l.r.job === CHOPPING || l.r.job === MINING)));
  }

  function construct(c, all) {
    const size = c.people.length;
    const queued = c.arch ? u8(c.arch.p + 0x7b) : 0;
    const count = (type) => c.of(type).length;
    const wants = [];
    if (!count(FARM)) wants.push(FARM);
    else if (!count(WORKSHOP)) wants.push(WORKSHOP);
    if (c.room - size - queued <= 1 && c.room < MOST_LABORERS) wants.push(HOUSE);
    if (!count(ACADEMY) && size >= 7) wants.push(ACADEMY);
    if (count(FARM) < 2 && size >= 11) wants.push(FARM);
    const far = c.people.filter((l) => l.r.job === CHOPPING || l.r.job === MINING).map((l) => find(l.r.target)).filter(Boolean).map(read)
      .filter((t) => Math.min(...c.stores.map((s) => near(s, t))) > 16);
    if (far.length >= 3 && count(STOREHOUSE) < 4) wants.push(STOREHOUSE);
    if (count(WORKSHOP) < 2 && size >= 18) wants.push(WORKSHOP);
    if (count(FARM) < 3 && size >= 22) wants.push(FARM);
    c.saving = null;
    // The first Workshop and the academy need the most room, so their ground is kept free from the start.
    c.plots = [];
    for (const type of [WORKSHOP, ACADEMY]) {
      if (!c.arch || count(type)) continue;
      const spot = siteFor(c, type, c.arch, 45, true);
      const s = shape(type);
      if (spot) c.memo.plots.set(type, { type, x: spot.x + s.dx, y: spot.y + s.dy, w: s.w, h: s.h, sure: true });
      else if (spot === false) {
        // Ground that is still being explored for it stays free as well.
        if (c.memo.plots.get(type)?.sure) c.memo.plots.delete(type);
        if (size >= 5) scout(c, type);
      }
      if (c.memo.plots.has(type)) c.plots.push(c.memo.plots.get(type));
    }
    if (c.sites.length || !c.arch) return;
    let cramped = null;
    for (const type of wants) {
      if (!call(0x4be800, 0x771130, MENU.indexOf(type), c.i, 0)) continue;
      const cost = price(type);
      const lack = missing(c, cost);
      const from = type === STOREHOUSE ? far[0] : type === HOUSE && c.court ? c.court : c.arch;
      const spot = siteFor(c, type, from, type === STOREHOUSE ? 12 : 45, lack.length > 0);
      if (lack.length) {
        c.saving = cost;
        c.doing.push(`Saving for a ${NAMES[type]}: ${lack.join(", ")} to go`);
        if (spot === false && type !== STOREHOUSE && size > 3) scout(c, type); // so that there is room by then
        return;
      }
      if (spot === false) { if (type !== STOREHOUSE) cramped ||= type; continue; }
      c.saving = cost;
      if (!spot) return;
      const l = helper(c, spot);
      if (!l) return;
      if (build(c, l, type, spot)) {
        l.used = true;
        c.memo.walks.delete(type);
        c.memo.refused.delete(type);
        note(`Started a ${NAMES[type]}`, memory.now);
        c.doing.push(`Building a ${NAMES[type]}`);
      } else memory.avoid.set(`${c.area}/${spot.x}/${spot.y}`, memory.now + 10 * MINUTE);
      return;
    }
    if (cramped) c.doing.push(scout(c, cramped) ? `Exploring for room for a ${NAMES[cramped]}` : `No known room for a ${NAMES[cramped]}`);
  }

  /** Partly seen open ground where the building may fit, judged only by the part that has been seen. */
  function promising(c, g, type) {
    const s = shape(type);
    let best = null;
    let least = Infinity;
    for (let y = Math.max(1, c.arch.y - 45); y < Math.min(g.h, c.arch.y + 45); y += 3) for (let x = Math.max(1, c.arch.x - 45); x < Math.min(g.w, c.arch.x + 45); x += 3) {
      const far = near({ x, y }, c.arch);
      if (far > 45 || far >= least || memory.avoid.get(`${c.area}/look/${x >> 3}/${y >> 3}`) > memory.now) continue;
      let hidden = 0;
      let bad = 0;
      for (let j = 0; j < s.h && bad < 4; j++) for (let i = 0; i < s.w; i++) {
        const at = cellAt(g, x + s.dx + i, y + s.dy + j);
        if (!at) bad = 9;
        else if (u8(at + 20) & 0x80) hidden++;
        else if (u16(at + 15) || u16(at + 4) !== 0xf) bad++;
      }
      if (bad > 3 || !hidden || hidden > s.w * s.h * 0.8) continue;
      const cost = far + hidden / 6;
      if (cost < least) { least = cost; best = { x, y, hidden }; }
    }
    return best;
  }

  /** Walks a laborer to the edge of the known land where there may be room, so that there is more of it to build on. */
  function scout(c, type) {
    const now = c.people.find((l) => l.h === c.memo.scout);
    if (now && walking(now.p) && !now.r.player) return true;
    // Now and then, not without end: after some walks that led to nothing, pause. The first Workshop cannot wait,
    // and the academy can hardly.
    const first = (type === WORKSHOP || type === ACADEMY) && !c.of(type).length;
    if (waits(`scout${c.i}`) || waits(`scout${c.i}/${type}`)) return false;
    if (c.memo.walks.get(type) >= (first ? 24 : 8)) { c.memo.walks.delete(type); c.memo.plots.delete(type); hold(`scout${c.i}/${type}`, 4); return false; }
    const g = c.ground ||= ground(c.area);
    const hope = type === MINE ? null : promising(c, g, type);
    if (first) {
      const s = shape(type);
      if (hope) c.memo.plots.set(type, { type, x: hope.x + s.dx, y: hope.y + s.dy, w: s.w, h: s.h });
      else c.memo.plots.delete(type);
    }
    let best = null;
    let least = hope ? Infinity : 55;
    for (let y = 1; y < g.h - 1; y++) for (let x = 1; x < g.w - 1; x++) {
      const at = g.cells + (x + y * g.w) * 21;
      if (u8(at + 20) & 0x80 || u16(at + 4) !== 0xf || u16(at + 15)) continue;
      if (explored(g, x - 1, y) && explored(g, x + 1, y) && explored(g, x, y - 1) && explored(g, x, y + 1)) continue;
      const far = near({ x, y }, hope || c.arch);
      if (far < least && !(memory.avoid.get(`${c.area}/walk/${x >> 2}/${y >> 2}`) > memory.now)) { least = far; best = { x, y }; }
    }
    const l = best && (now && idle(now) ? now : helper(c, best));
    if (!l) return false;
    memory.avoid.set(`${c.area}/walk/${best.x >> 2}/${best.y >> 2}`, memory.now + (hope ? 3 : 15) * MINUTE);
    if (hope) { // on to the next place once three walks have shown nothing more of this one
      const place = `${c.area}/look/${hope.x >> 3}/${hope.y >> 3}`;
      const was = memory.looks.get(place);
      const vain = was && hope.hidden >= was.hidden ? was.vain + 1 : 0;
      memory.looks.set(place, { hidden: hope.hidden, vain });
      if (vain === 2) { memory.looks.delete(place); memory.avoid.set(place, memory.now + 10 * MINUTE); }
    }
    order(l, 0x0a, best.x, best.y);
    settle(l);
    l.used = true;
    if (!(memory.now - c.memo.told < 3 * MINUTE)) { c.memo.told = memory.now; note(`Sent a laborer to explore for ${type === MINE ? "an iron mine" : "building room"}`, memory.now); }
    c.memo.walks.set(type, (c.memo.walks.get(type) || 0) + 1);
    hold(`scout${c.i}`, first ? (type === WORKSHOP ? 1 / 60 : 1 / 12) : 1 / 3);
    c.memo.scout = l.h;
    for (const [key, search] of memory.sites) if (search.failed && key.startsWith(`${c.i}/`)) memory.sites.delete(key);
    return true;
  }

  function tend(c) {
    for (const site of c.sites) {
      c.doing.push(`Building a ${NAMES[site.type] || "new building"}`);
      const crew = c.people.filter((l) => l.used || ((l.r.job === BUILDING || l.r.job === REPAIRING) && (l.r.target === site.h || near(l, site) < 16))).length;
      if (crew >= (c.people.length >= 9 ? 3 : 2)) continue;
      const l = helper(c, site);
      if (l) { order(l, 0x1c, site.x, site.y); settle(l); l.used = true; }
    }
    let mending = c.people.filter((l) => l.r.job === REPAIRING).length;
    for (const e of c.buildings) {
      const before = memory.hp.get(e.h);
      if (!before || e.hp < before.hp) memory.hp.set(e.h, { hp: e.hp, hit: before ? memory.now : -Infinity });
      else before.hp = e.hp;
      if (!finished(e) || e.hp >= e.max * 0.9 || mending >= 2) continue;
      if (memory.now - memory.hp.get(e.h).hit < 15 * SECOND) continue; // still under attack
      if (c.people.some((l) => l.r.job === REPAIRING && l.r.target === e.h)) continue;
      const l = helper(c, e);
      if (!l) break;
      order(l, 0xcd, 0, 0, e.h);
      settle(l);
      l.used = true;
      mending++;
      note("Sent a laborer to repair a building", memory.now);
    }
  }

  function recruit(c) {
    if (!c.arch) return;
    const { memo } = c;
    const queued = u8(c.arch.p + 0x7b);
    if (memo.hiring !== undefined) {
      if (memo.born > memo.hiring) memo.hiring = undefined;
      else if (queued) memo.unqueued = 0;
      else if (++memo.unqueued > 3) { memo.hiring = undefined; hold(`recruit${c.i}`, 5); } // the player cancelled it
      else return;
    }
    const nobody = !c.people.length && !c.laborers; // Without a single laborer nothing can ever come in, so then the reserve may be used.
    if (!nobody && !c.of(FARM).length) return;
    if (queued || c.laborers >= c.room || c.people.length >= MOST_LABORERS) return;
    if (waits(`recruit${c.i}`)) { c.doing.push("Not recruiting for a while, because you cancelled it"); return; }
    if (!nobody && memory.lost.filter((x) => x.city === c.i && memory.now - x.now < 2 * MINUTE).length > 1) { c.doing.push("Not recruiting: laborers are being killed"); return; }
    if (nobody) {
      const short = [CORN, TIMBER].filter((good) => stock(c, good) < 20).map((good) => `${20 - stock(c, good)} ${GOODS[good]}`);
      if (short.length) { c.doing.push(`No laborers left, and ${short.join(" and ")} short of recruiting one`); return; }
    } else if (missing(c, [[CORN, 20 + 2 * c.cooking], [TIMBER, 20]]).length || (!c.ready(FARM).length && c.people.length >= 7)) return;
    if (call(0x421410, c.arch.p)) {
      Object.assign(memo, { hiring: memo.born, unqueued: 0 });
      note("Recruited a laborer", memory.now);
      c.doing.push("Recruiting a laborer");
    }
  }

  function tax(c) {
    const { memo } = c;
    if (c.tax !== memo.tax) { memo.tax = c.tax; memo.yours = true; memo.chosen = memory.now; }
    if (memo.yours) { c.doing.push(`Tax stays at your ${c.tax}%`); return; }
    const month = i32(0x706761) * 12 + i32(0x706765);
    if (month === memo.taxed) return;
    memo.taxed = month;
    const fell = c.morale < memo.morale;
    memo.morale = c.morale;
    let rate = Math.min(c.tax, 30); // a city won back may still have the enemy's
    if (c.morale >= 92 && !fell) rate = Math.max(rate, Math.min(30, rate + 5));
    else if (c.morale < 80 || (fell && c.morale < 88)) rate = Math.min(rate, Math.max(5, rate - 5));
    if (rate === c.tax) return;
    call(0x4508f0, c.p, rate);
    memo.tax = u8(c.p + 0x1ba);
    note(`${rate > c.tax ? "Raised" : "Lowered"} the tax to ${rate}%, morale is ${c.morale}`, memory.now);
  }

  function economy(c, all) {
    for (const l of c.people) {
      if (l.r.player || !untouched(l)) continue;
      const stuck = memory.now - l.r.moved;
      if ((l.r.state === 1 && stuck > 25 * SECOND) || (l.r.state === 7 && stuck > 90 * SECOND)) {
        if (l.r.target) memory.avoid.set(l.r.target, memory.now + 5 * MINUTE);
        call(0x443010, l.p, 1);
        settle(l);
      } else if ((l.r.job === FARMING || l.r.job === CRAFTING) && l.r.makes <= 1 && memory.now - l.r.given > 5 * SECOND) {
        // A seat without a task.
        call(0x443010, l.p, 1);
        settle(l);
      } else if (l.r.job === FARMING && l.r.state === 7 && stock(c, TIMBER) - kept(TIMBER) < 40) {
        // About to pay for a field out of the reserve.
        call(0x443010, l.p, 1);
        settle(l);
      }
    }
    tend(c);
    construct(c, all);
    recruit(c);
    tax(c);
    const supply = supplied(c, all);
    // Iron is wanted, and no mine has been seen within reach.
    const seen = (e) => e.area === c.area && u16(e.p + 0x7c) > 0 && explored(c.ground ||= ground(c.area), e.x, e.y) && c.stores.some((s) => near(e, s) < 60);
    if (c.arch && c.people.length >= 8 && c.of(WORKSHOP).length && (settings.economy.priority === "iron" || memory.now - memory.ore < MINUTE) && !all.mines.some(seen)) {
      scout(c, MINE);
      c.doing.push("No iron mine known yet");
    }
    const given = new Map();
    for (const l of c.people) {
      if (l.used || !idle(l)) continue;
      const good = employ(c, all, l, supply);
      if (good >= 0) given.set(good, (given.get(good) || 0) + 1);
    }
    for (const [good, n] of given) note(`Put ${n === 1 ? "a laborer" : `${n} laborers`} on ${GOODS[good]}`, memory.now);
    // Food and wine use up corn and meat, so stop before the reserve is touched.
    const dry = c.cooking > 0 && free(c, CORN) < c.cooking;
    if (dry) {
      for (const l of c.people) {
        if (l.used || l.r.player || !untouched(l) || l.r.job !== CRAFTING) continue;
        call(0x443010, l.p, 1);
        settle(l);
      }
    } else if (memory.now - c.memo.balanced > 20 * SECOND) {
      c.memo.balanced = memory.now;
      const rank = (l) => supply.level[makingOf(l)];
      const l = c.people.filter((l) => !l.used && movable(l) && makingOf(l) >= 0).sort((a, b) => rank(b) - rank(a))[0];
      if (l) {
        const from = makingOf(l);
        const need = Math.min(...[...GOODS.keys()].map((good) => (good !== from && placeFor(c, all, l, good) ? supply.level[good] : Infinity)));
        if (need < supply.level[from] * 0.5) {
          supply.level[from] = Infinity;
          const good = employ(c, all, l, supply);
          if (good >= 0 && good !== from) note(`Moved a laborer from ${GOODS[from]} to ${GOODS[good]}`, memory.now);
        }
      }
    }
    if (!c.doing.length || (c.doing.length === 1 && c.doing[0].startsWith("Tax"))) {
      const teams = GOODS.map((name, good) => [name, c.people.filter((l) => makingOf(l) === good).length]).filter(([, n]) => n);
      c.doing.push(teams.length ? `At work: ${teams.map(([name, n]) => `${n} on ${name}`).join(", ")}` : "Waiting for free laborers");
    }
  }

  // ---------------------------------------------------------------- supply

  function supply(cities, all) {
    const stops = all.own.filter((e) => (e.type === CAMP && i32(e.p + 0xa6)) || e.type === WAGON);
    if (!stops.length) return "No camp or Support Wagon to supply";
    let low = 0;
    let blocked = "";
    for (const e of stops) {
      const [food, wine] = e.type === CAMP ? [0x92, 0x9e] : [0x2fd, 0x309];
      const store = [[FOOD, i32(e.p + food), i32(e.p + food + 4)], [WINE, i32(e.p + wine), i32(e.p + wine + 4)]];
      const seen = memory.wagons.get(e.h);
      if (!seen || seen.x !== e.x || seen.y !== e.y) memory.wagons.set(e.h, { x: e.x, y: e.y, since: memory.now });
      if (store.every(([, now, most]) => now >= most * 0.6)) continue;
      low++;
      if (e.type === WAGON && memory.now - memory.wagons.get(e.h).since < 10 * SECOND) { blocked = "Waiting for the Support Wagon to stop"; continue; }
      const home = cities.find((c) => c.area === e.area);
      if (e.type === WAGON && home) { // inside the city it loads at once
        let loaded = 0;
        for (const [good, now, most] of store) {
          const n = Math.min(most - now, stock(home, good) - 40);
          if (n > 0) { call(good === FOOD ? 0x50b720 : 0x50b800, e.p, n); loaded += n; }
        }
        if (loaded) note("Loaded a Support Wagon", memory.now); else blocked = "Not enough food in the city";
        continue;
      }
      if (all.others.some((o) => o.area === e.area && o.country !== 0 && near(o, e) < 15)) { blocked = "Enemies are too close to a camp"; continue; }
      const carriers = all.own.filter((l) => l.type === LABORER && u8(l.p + 0x177) === CARRYING && u16(l.p + 0x1c2) === e.h).length;
      if (carriers >= (all.own.length > 60 ? 2 : 1)) continue;
      const from = closest(e, cities.filter((c) => stock(c, FOOD) >= 40 + GAIN && c.people.length > 4), (c) => -stock(c, FOOD));
      const l = from && (from.people.find((x) => !x.used && idle(x)) || (settings.economy.on && from.people.find((x) => !x.used && movable(x) && x.r.job !== FARMING)));
      if (!l) { blocked = from ? "Waiting for a free laborer" : "Not enough food in the city"; continue; }
      const [f, w] = store.map(([good, now, most]) => Math.max(0, Math.min(most - now, stock(from, good) - 40)));
      const b = buffer();
      [e.h, 0, 0, 0, 0, f, w].forEach((value, i) => w32(b + 4 * i, value));
      order(l, 0xca, 0, 0, b);
      settle(l);
      l.used = true;
      note(`Sent food and wine to a ${e.type === CAMP ? "camp" : "Support Wagon"}`, memory.now);
    }
    if (blocked) return blocked;
    return low ? `Supplying ${low} of ${stops.length} camps and wagons` : `${stops.length === 1 ? "Your camp or wagon is" : `All ${stops.length} camps and wagons are`} well stocked`;
  }

  // --------------------------------------------------------------- affairs

  // Research lines in the order the Steward wants them. A page's next tier opens when the one below is complete.
  const STUDY = {
    prosperity: [1, 0, 5, 3, 4, 2, 9, 6, 7, 8, 10, 12, 13, 14, 15, 11, 22, 17, 18, 19, 20, 21, 16, 24, 23, 26, 27, 28, 25],
    warfare: [12, 13, 14, 15, 11, 1, 0, 5, 3, 4, 2, 9, 17, 18, 19, 20, 21, 16, 22, 6, 7, 8, 10, 23, 24, 26, 27, 25, 28],
  };
  function words(packed) {
    let p = call(0x65d5e0, 0xc73aa0, packed >>> 20, packed & 0xfffff);
    let out = "";
    for (let c; p && out.length < 60 && (c = u16(p)); p += 2) out += String.fromCharCode(c);
    return out.trim();
  }
  function bill(ask) {
    const b = buffer();
    for (let i = 0; i < 4; i++) { w32(b + 8 * i, -1); w32(b + 8 * i + 4, 0); }
    ask(b);
    const cost = [];
    for (let i = 0; i < 4; i++) if (i32(b + 8 * i) >= 0 && i32(b + 8 * i + 4) > 0) cost.push([Math.min(GOLD, i32(b + 8 * i)) > WINE ? GOLD : i32(b + 8 * i), i32(b + 8 * i + 4)]);
    return cost;
  }
  const science = (k, line, step) => bill((b) => call(0x47e460, 0x707a48, b, line, step, u8(k + 0x1ac)));
  const promotion = (k) => bill((b) => call(0x463f10, k, b));

  function officers(k) {
    const heroes = [];
    for (let i = 0; i < u16(k + 0x11b4); i++) { const p = find(u16(k + 0x11ba + 2 * i)); if (p) heroes.push(p); }
    const open = settings.affairs.priority === "warfare" ? [1, 0, 3, 2] : [1, 3, 0, 2];
    const FIT = [0x602be0, 0x602ac0, 0x602b50, 0x602c70];
    let empty = 0;
    for (const post of open) {
      const now = u16(k + 0x125a + 2 * post);
      const before = memory.posts[post];
      if (!now && before && find(before)) { hold(`post${post}`, 10); hold(`hero${before}`, 10); } // the player dismissed this officer
      memory.posts[post] = now;
      if (now) continue;
      empty++;
      if (waits(`post${post}`)) continue;
      const spare = heroes.filter((p) => (u32(p + 0x378) & 0xff) === 0xff && !waits(`hero${u16(p + 0x20)}`));
      if (!spare.length) continue;
      const best = closest(null, spare, (p) => -call(FIT[post], p));
      if (!call(0x460ad0, k, post, u16(best + 0x20))) continue;
      memory.posts[post] = u16(k + 0x125a + 2 * post);
      if (!memory.posts[post]) continue;
      empty--;
      note(`${words(call(0x602d80, best))} is now ${POSTS[post]} Officer`, memory.now);
    }
    return empty;
  }

  function relief(cities) {
    const ASK = 0x8dab38;
    const open = u32(0x8e02df) && u32(u32(0x8e02df) + 0x58) === ASK;
    if (!open) { memory.question = 0; return ""; }
    memory.question ||= memory.now;
    const c = cities.find((x) => x.i === i32(ASK + 0x49c));
    if (!c) return "";
    const at = c.p + 0x1cf + 16 * i32(ASK + 0x4a0);
    const lack = missing(c, [[CORN, i32(at + 8)], [GOLD, i32(at + 12)]].filter(([, n]) => n > 0));
    if (lack.length) return `Disaster relief would break your reserve (${lack.join(", ")} short). You decide.`;
    if (memory.now - memory.question < 4 * SECOND) return "Disaster: sending relief in a moment";
    call(u32(u32(ASK)), ASK, 0x486, 0, 0);
    note("Sent disaster relief", memory.now);
    return "Sent disaster relief";
  }

  function rites(c, k) {
    const temple = c.ready(TEMPLE)[0];
    if (!temple) return "";
    const busy = u8(temple.p + 0x7b);
    if (memory.rite === temple.h && !busy) {
      if (!u32(c.p + 0x2cf)) hold("rite", 10); // the player cancelled it
      memory.rite = 0;
    }
    if (busy || waits("rite") || !u16(k + 0x125e)) return "";
    const farms = 8; // the God of Agriculture doubles the farms for a while
    const at = 0x6c60c8 + 0x22 * farms;
    if (u16(temple.p + 0x80) < u16(at + 0x20) || u32(c.p + 0x2cf)) return "";
    const need = [[FOOD, u16(at + 0x1a)], [WINE, u16(at + 0x1c)], [MEAT, u16(at + 0x1e)]];
    if (need.some(([good, n]) => stock(c, good) < n + 80)) return "";
    if (!call(0x423430, temple.p, farms)) return "";
    memory.rite = temple.h;
    note("Began the Sacrifice to God of Agriculture", memory.now);
    return "Holding a sacrifice";
  }

  function study(cities, k, vacant) {
    const c = cities.find((x) => x.ready(ACADEMY).length);
    if (!c) { memory.task = null; return "Research needs a National Academy"; }
    const academy = c.ready(ACADEMY)[0];
    // Work that ends without being finished was cancelled by the player, who then gets to choose.
    const task = memory.task?.at === academy.h ? memory.task : null;
    memory.task = null;
    if (u8(k + 0x1137)) {
      memory.task = task?.price ? task : { at: academy.h, price: String(promotion(k)) };
      return "Improving the National Academy";
    }
    if (task?.price && String(promotion(k)) === task.price) hold("academy", 10);
    if (u8(academy.p + 0x82)) {
      memory.held.delete("academy");
      memory.task = { at: academy.h, line: u8(academy.p + 0x7b), step: u8(academy.p + 0x7c) };
      const share = Math.floor(100 * u16(academy.p + 0x80) / Math.max(1, u16(academy.p + 0x7e)));
      return `Researching${memory.sciences ? ` ${memory.sciences}` : ""}, ${share}%`;
    }
    memory.sciences = null;
    const all = Array.from({ length: u16(k + 0x11ae) }, (_, i) => k + 0x113a + 4 * i)
      .map((at) => ({ at, line: u8(at + 1), step: u8(at + 2), done: u8(at + 3) }));
    if (task && !task.price && all.some((x) => x.line === task.line && x.step === task.step && !x.done)) hold("academy", 10);
    if (waits("academy")) return "Research waits for your choice, because you cancelled the last one";
    const comes = (good) => good === GOLD || c.people.some((l) => makingOf(l) === good);
    // What the city is saving for goes first, and as much again stays for the player's troops.
    const short = (cost) => missing(c, cost.map(([good, n]) => [good, (comes(good) ? 2 : 1) * n + (c.saving?.find(([g]) => g === good)?.[1] || 0)]));
    const upgrade = u8(k + 0x1136) ? promotion(k) : [];
    if (upgrade.length && !short(upgrade).length) {
      if (call(0x41a2c0, academy.p)) { memory.task = { at: academy.h, price: String(upgrade) }; note("Began improving the National Academy", memory.now); return "Improving the National Academy"; }
    }
    const open = all.filter((x) => !x.done);
    if (!open.length) return vacant ? "Advanced research needs a Science Officer" : "Nothing left to research";
    const lines = STUDY[settings.affairs.priority] || STUDY.prosperity;
    open.sort((a, b) => lines.indexOf(a.line) - lines.indexOf(b.line) || a.step - b.step);
    // Take the first wanted one, but pass over any that needs a good nobody here is bringing in.
    const lacks = (x) => (x.cost ||= science(k, x.line, x.step)).filter(([good, n]) => short([[good, n]]).length);
    const next = open.find((x) => lacks(x).every(([good]) => comes(good))) || open[0];
    const lack = short(next.cost);
    const rules = u32(0x707a48);
    const name = words(u32(u32(0x707a48 + 8) + 13 * u8(rules + 26 * next.line + next.step) + 1));
    if (lack.length) {
      memory.ore = lacks(next).some(([good]) => good === IRON) ? memory.now : -Infinity;
      const none = lacks(next).map(([good]) => good).filter((good) => !comes(good)).map(nameOf);
      return `Saving to research ${name}: ${lack.join(", ")} to go${none.length ? `, but nobody is bringing in ${none.join(" or ")}` : ""}`;
    }
    if (!call(0x418aa0, academy.p, next.at)) return `The academy cannot start ${name} yet`;
    memory.sciences = name;
    memory.task = { at: academy.h, line: next.line, step: next.step };
    note(`Began researching ${name}`, memory.now);
    return `Researching ${name}`;
  }

  function affairs(cities) {
    const k = countryAt(me());
    const urgent = relief(cities);
    const empty = officers(k);
    const rite = cities.map((c) => rites(c, k)).find(Boolean);
    const research = study(cities, k, !u16(k + 0x125c));
    return urgent || rite || (empty ? `${research}. ${empty === 1 ? "One post has" : `${empty} posts have`} no hero` : research);
  }

  // --------------------------------------------------------------- running

  function away() {
    if (u32(0x708a70) !== 2) return "Starts when a map is open";
    if (u8(0x946ccd)) return "Off in multiplayer";
    if (u8(0x946ccc) && i32(0x8bfd70) === 3) return "Off in the training mission";
    if (!u8(0x946ccf) || me() > 8 || !countryAt(me())) return "Waiting for the game";
    if (u32(0x8b9257)) return "Waiting for the story to go on";
    return "";
  }

  function think() {
    const all = look();
    const cities = [];
    for (let i = 0; i < u32(0x8b57f5); i++) { const c = city(i); if (c.p && c.owner === me()) cities.push(c); }
    all.cities = cities.length;
    status = {};
    memory.until = performance.now() + 5; // for all searches together
    for (const i of memory.cities.keys()) if (!cities.some((c) => c.i === i)) memory.cities.delete(i); // lost
    if (!cities.length) { idleReason = "You have no city yet"; return; }
    for (const c of cities) { survey(c, all); c.doing = []; }
    for (const [key, until] of memory.avoid) if (until <= memory.now) memory.avoid.delete(key);
    if (settings.supply.on) status.supply = supply(cities, all);
    if (settings.economy.on) {
      const first = memory.turn++ % cities.length; // so that every city gets its share of the searching
      for (const c of [...cities.slice(first), ...cities.slice(0, first)]) economy(c, all);
      status.economy = cities.map((c, i) => (cities.length > 1 ? `City ${i + 1}: ` : "") + c.doing.join(". ")).join(". ");
    }
    if (settings.affairs.on) status.affairs = affairs(cities);
    remember();
  }

  return {
    configure(next) {
      const back = configured && next.economy.on && !settings.economy.on;
      configured = true;
      settings = next;
      // Switching Economy off and on again hands the tax and every laborer back to the Steward.
      if (!back || u32(0x708a70) !== 2) return;
      choices[mapNow()] = { laborers: [], taxes: [] };
      if (memory) {
        memory.cities.clear();
        memory.yours = { laborers: new Map(), taxes: new Map() };
        for (const r of memory.laborers.values()) r.player = false;
      }
    },
    /** The player's choices from an earlier visit, as report() gave them. */
    recall(kept) {
      for (const [map, x] of Object.entries(kept || {})) if (Array.isArray(x?.laborers) && Array.isArray(x.taxes)) choices[map] ||= x;
    },
    /** Call between two game updates. True when there is something new to report. */
    tick() {
      if (!settings.economy.on && !settings.supply.on && !settings.affairs.on) return false;
      const reason = away();
      if (reason) {
        const changed = reason !== idleReason;
        idleReason = reason;
        if (u32(0x708a70) !== 2) memory = null;
        return changed;
      }
      const now = clock();
      // Another map or a loaded game: nothing remembered is still true.
      if (!memory || now < memory.seen || now - memory.seen > MINUTE || memory.country !== countryAt(me())) { forget(now); memory.country = countryAt(me()); }
      if (u32(0x932d8c) || now - memory.seen < 8 && memory.thought) return false;
      memory.seen = memory.now = now;
      watch(now);
      if (memory.thought && now - memory.thought < SECOND) return false;
      memory.thought = now;
      idleReason = "";
      think();
      return true;
    },
    report: () => ({ choices, areas: status, idle: idleReason, log: log.map(({ when, text, times }) => ({ when, text: times > 1 ? `${text} (${times} times)` : text })) }),
  };
};
