// The Steward's panel: three switches, their priorities, reserves and a log.
// The rules themselves run beside the game, in steward.js.
window.stewardPanel = (send) => {
  const AREAS = {
    economy: { name: "Economy", help: "Recruits laborers, gives idle ones work, builds, repairs and sets the tax.",
      priorities: { balanced: "Balanced", food: "Food first", timber: "Timber first", iron: "Iron first" } },
    supply: { name: "Supply", help: "Keeps camps and Support Wagons stocked with food and wine." },
    affairs: { name: "Affairs", help: "Chooses research, fills the officer posts and sends relief.",
      priorities: { prosperity: "Prosperity", warfare: "Warfare" } },
  };
  const RESERVES = { gold: [0, 50, 100, 300, 600, 1000], corn: [0, 20, 100, 200, 400, 800], timber: [0, 50, 100, 200, 400, 800] };
  const DEFAULTS = {
    economy: { on: true, priority: "balanced" }, supply: { on: true }, affairs: { on: true, priority: "prosperity" },
    reserve: { gold: 50, corn: 20, timber: 50 },
  };
  const button = document.getElementById("steward");
  const panel = document.getElementById("council");
  const make = (tag, fields = {}, ...children) => {
    const element = Object.assign(document.createElement(tag), fields);
    element.append(...children);
    return element;
  };

  const settings = structuredClone(DEFAULTS);
  try {
    const kept = JSON.parse(localStorage.getItem("steward")) || {};
    for (const key of Object.keys(DEFAULTS)) Object.assign(settings[key], kept[key]);
  } catch { /* nothing kept, or storage is closed to this page */ }
  function changed() {
    try { localStorage.setItem("steward", JSON.stringify(settings)); } catch { /* applies to this visit only */ }
    send("steward", { settings });
    show();
  }

  const rows = {};
  const pick = (label, options, value, set) => {
    const select = make("select", { ariaLabel: label });
    for (const [key, name] of options) select.append(make("option", { value: key, textContent: name }));
    select.value = String(value);
    select.onchange = () => { set(select.value); changed(); };
    return select;
  };
  for (const [key, area] of Object.entries(AREAS)) {
    const toggle = make("button", { className: "switch", type: "button", ariaLabel: `${area.name} help` });
    toggle.setAttribute("role", "switch");
    toggle.onclick = () => { settings[key].on = !settings[key].on; changed(); };
    const line = make("p", { className: "doing" });
    const row = make("section", {}, make("header", {}, make("h3", { textContent: area.name }), toggle), line);
    if (area.priorities) {
      row.append(pick(`${area.name} priority`, Object.entries(area.priorities), settings[key].priority, (value) => { settings[key].priority = value; }));
    }
    rows[key] = { toggle, line };
    panel.append(row);
  }
  const reserves = make("div", { className: "reserves" });
  for (const [good, steps] of Object.entries(RESERVES)) {
    reserves.append(make("label", {}, `${good[0].toUpperCase()}${good.slice(1)}`,
      pick(`${good} to keep`, steps.map((n) => [n, n || "None"]), settings.reserve[good], (value) => { settings.reserve[good] = Number(value); })));
  }
  let choices = null;
  try { choices = JSON.parse(localStorage.getItem("steward-choices")); } catch { /* nothing kept */ }
  const log = make("ol");
  panel.append(make("section", {}, make("h3", { textContent: "Always keep" }), reserves),
    make("section", { className: "log" }, make("h3", { textContent: "Done so far" }), log));

  let report = { areas: {}, log: [] };
  function show() {
    const active = Object.keys(AREAS).filter((key) => settings[key].on).length;
    button.setAttribute("aria-pressed", String(active > 0));
    for (const [key, { toggle, line }] of Object.entries(rows)) {
      toggle.setAttribute("aria-checked", String(settings[key].on));
      line.textContent = !settings[key].on ? AREAS[key].help : report.idle || report.areas[key] || "Looking around";
    }
    if (panel.hidden) return;
    log.replaceChildren(...(report.log.length ? report.log : [{ text: "Nothing yet." }])
      .map(({ when, text }) => make("li", {}, ...(when ? [make("time", { textContent: when })] : []), text)));
  }
  button.onclick = () => {
    panel.hidden = !panel.hidden;
    button.setAttribute("aria-expanded", String(!panel.hidden));
    show();
  };
  panel.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !panel.hidden) { event.preventDefault(); button.click(); button.focus(); }
  });
  show();
  return {
    start: () => send("steward", { settings, choices }),
    report(data) {
      report = data;
      const now = JSON.stringify(data.choices);
      if (now && now !== "{}" && now !== JSON.stringify(choices)) {
        choices = data.choices;
        try { localStorage.setItem("steward-choices", now); } catch { /* applies to this visit only */ }
      }
      show();
    },
    owns: (target) => panel.contains(target),
  };
};
