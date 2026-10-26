(() => {
  // mobile menu
  const toggle = document.querySelector(".menu-btn");
  const nav = document.getElementById("site-nav");
  if (toggle && nav) {
    toggle.addEventListener("click", () => {
      const open = toggle.getAttribute("aria-expanded") === "true";
      toggle.setAttribute("aria-expanded", String(!open));
      nav.classList.toggle("open", !open);
    });
  }

  // reveal on scroll
  const items = document.querySelectorAll(".rv");
  if ("IntersectionObserver" in window) {
    const io = new IntersectionObserver(es => es.forEach(e => {
      if (e.isIntersecting) { e.target.classList.add("in"); io.unobserve(e.target); }
    }), { threshold: 0.12 });
    items.forEach(n => io.observe(n));
  } else {
    items.forEach(n => n.classList.add("in"));
  }

  // category filter (workflow library)
  const filters = document.querySelector(".filters");
  if (filters) {
    const cards = document.querySelectorAll("[data-cat]");
    filters.addEventListener("click", e => {
      const b = e.target.closest("button");
      if (!b) return;
      filters.querySelectorAll("button").forEach(x => x.setAttribute("aria-pressed", String(x === b)));
      const cat = b.dataset.filter;
      cards.forEach(c => c.classList.toggle("hide", cat !== "all" && c.dataset.cat !== cat));
    });
  }

  // self-audit checklist scorer
  const check = document.querySelector(".check");
  if (check) {
    const qs = [...check.querySelectorAll(".check-q")];
    const out = document.getElementById("score");
    const n = document.getElementById("score-n");
    const h = document.getElementById("score-h");
    const p = document.getElementById("score-p");
    const verdicts = [
      [0, "Answer the questions above", "Mark each one yes or no. Your answers stay in this browser; nothing is sent anywhere."],
      [1, "Mostly running on systems", "A few leaks, but the operating model is holding. A focused Automation Sprint on the worst one is probably enough."],
      [3, "The founder is still the router", "Several decisions and data pulls route through one person. Start with the Systems Map so you fix the right constraint first."],
      [5, "Memory is the operating system", "Most of the company runs through someone's head. Start with a Systems Map, then plan for ongoing systems leadership, not a one-off fix."],
    ];
    const render = () => {
      const answered = qs.filter(q => q.dataset.v !== undefined);
      const yes = answered.filter(q => q.dataset.v === "1").length;
      n.textContent = yes;
      let v = verdicts[0];
      if (answered.length === qs.length) v = verdicts.filter(x => x[0] <= Math.max(1, yes)).pop();
      h.textContent = v[1];
      p.textContent = v[2];
      out.dataset.done = String(answered.length === qs.length);
    };
    qs.forEach(q => q.querySelectorAll("button").forEach(b => b.addEventListener("click", () => {
      q.dataset.v = b.dataset.v;
      q.querySelectorAll("button").forEach(x => x.setAttribute("aria-pressed", String(x === b)));
      render();
    })));
    render();
  }
})();
