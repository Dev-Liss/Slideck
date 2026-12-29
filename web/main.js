// Slideck Web — Product Showcase Interactions & GitHub Release Metadata

const GITHUB_REPO = "Dev-Liss/Slideck";
const INSTALLER_NAME = "Slideck-Setup.exe";
const RELEASES_PAGE_URL = `https://github.com/${GITHUB_REPO}/releases`;
const RELEASES_API_URL = `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`;
const ALL_RELEASES_API_URL = `https://api.github.com/repos/${GITHUB_REPO}/releases?per_page=10`;

const reducedMotionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
const prefersReducedMotion = () => reducedMotionQuery.matches;

// === Interruptible 1D Spring for Fluid Pill Navigation ===
class Spring1D {
  constructor(initialValue = 0) {
    this.value = initialValue;
    this.target = initialValue;
    this.velocity = 0;
    this.rafId = null;
    this.lastTime = 0;
    this.onUpdate = null;
  }

  stop() {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  setImmediate(value, onUpdate = null) {
    this.stop();
    this.value = value;
    this.target = value;
    this.velocity = 0;
    if (onUpdate) this.onUpdate = onUpdate;
    if (this.onUpdate) this.onUpdate(value);
  }

  animateTo(target, { dampingRatio = 0.88, response = 0.34, onUpdate = null } = {}) {
    if (onUpdate) this.onUpdate = onUpdate;
    this.target = target;

    if (prefersReducedMotion()) {
      this.setImmediate(target, this.onUpdate);
      return;
    }

    const stiffness = Math.pow((2 * Math.PI) / Math.max(0.08, response), 2);
    const damping = (4 * Math.PI * dampingRatio) / Math.max(0.08, response);

    if (this.rafId !== null) return; // Retarget smoothly in-flight without resetting velocity
    this.lastTime = performance.now();

    const step = (now) => {
      const rawDt = Math.min(0.05, Math.max(0.001, (now - this.lastTime) / 1000));
      this.lastTime = now;
      const subSteps = Math.max(1, Math.ceil(rawDt / 0.004));
      const dt = rawDt / subSteps;

      for (let i = 0; i < subSteps; i++) {
        const force = -stiffness * (this.value - this.target) - damping * this.velocity;
        this.velocity += force * dt;
        this.value += this.velocity * dt;
      }

      if (this.onUpdate) this.onUpdate(this.value);

      if (Math.abs(this.value - this.target) < 0.2 && Math.abs(this.velocity) < 0.5) {
        this.value = this.target;
        this.velocity = 0;
        this.rafId = null;
        if (this.onUpdate) this.onUpdate(this.value);
        return;
      }

      this.rafId = requestAnimationFrame(step);
    };

    this.rafId = requestAnimationFrame(step);
  }
}

// === Floating Sticky Nav Scroll Effect ===
const topNavWrap = document.getElementById("top-nav-wrap");
function syncNavScroll() {
  if (!topNavWrap) return;
  topNavWrap.classList.toggle("is-scrolled", window.scrollY > 10);
}
window.addEventListener("scroll", syncNavScroll, { passive: true });
syncNavScroll();

// === Segmented Pill Spring Sliding Indicator ===
const pillNav = document.getElementById("pill-nav");
const pillIndicator = document.getElementById("pill-nav-indicator");
const navItems = Array.from(document.querySelectorAll(".pill-nav-item[data-section]"));

const indicatorX = new Spring1D(0);
const indicatorW = new Spring1D(0);
let currentNavTarget = navItems[0] || null;
let scrollLockTimer = null;
let isProgrammaticScroll = false;

function paintIndicator() {
  if (!pillIndicator) return;
  pillIndicator.style.transform = `translate3d(${indicatorX.value.toFixed(2)}px, 0, 0)`;
  pillIndicator.style.width = `${indicatorW.value.toFixed(2)}px`;
}

function moveNavIndicator(targetEl, immediate = false) {
  if (!pillNav || !pillIndicator || !targetEl) return;
  currentNavTarget = targetEl;

  navItems.forEach((item) => {
    const isActive = item === targetEl;
    item.classList.toggle("active", isActive);
    if (isActive) item.setAttribute("aria-current", "page");
    else item.removeAttribute("aria-current");
  });

  const left = targetEl.offsetLeft;
  const width = targetEl.offsetWidth;

  pillNav.classList.add("has-indicator");
  pillIndicator.style.opacity = "1";

  if (immediate || prefersReducedMotion()) {
    indicatorX.setImmediate(left, paintIndicator);
    indicatorW.setImmediate(width, paintIndicator);
  } else {
    indicatorX.animateTo(left, { dampingRatio: 0.88, response: 0.34, onUpdate: paintIndicator });
    indicatorW.animateTo(width, { dampingRatio: 0.92, response: 0.32, onUpdate: paintIndicator });
  }
}

function lockScrollSpyBriefly() {
  isProgrammaticScroll = true;
  if (scrollLockTimer) clearTimeout(scrollLockTimer);
  scrollLockTimer = setTimeout(() => {
    isProgrammaticScroll = false;
    scrollLockTimer = null;
  }, 850);
}

window.addEventListener(
  "scrollend",
  () => {
    if (isProgrammaticScroll) {
      isProgrammaticScroll = false;
      if (scrollLockTimer) {
        clearTimeout(scrollLockTimer);
        scrollLockTimer = null;
      }
    }
  },
  { passive: true }
);

navItems.forEach((item) => {
  item.addEventListener("click", (e) => {
    const targetId = item.dataset.section;
    const section = targetId ? document.getElementById(targetId) : null;
    if (section) {
      e.preventDefault();
      lockScrollSpyBriefly();
      moveNavIndicator(item);
      if (targetId === "top") {
        window.scrollTo({
          top: 0,
          behavior: prefersReducedMotion() ? "auto" : "smooth"
        });
      } else {
        section.scrollIntoView({
          behavior: prefersReducedMotion() ? "auto" : "smooth",
          block: "start"
        });
      }
    } else {
      moveNavIndicator(item);
    }
  });
});

// Sync active pill with manual scroll position
const sectionIds = ["top", "preview", "how-it-works"];
const sections = sectionIds
  .map((id) => document.getElementById(id))
  .filter(Boolean);

function syncActiveSection() {
  if (isProgrammaticScroll) return;

  const scrollPos = window.scrollY + 200;
  let activeId = "top";
  for (const sec of sections) {
    if (sec.offsetTop <= scrollPos) {
      activeId = sec.id;
    }
  }
  const matchingNav = navItems.find((n) => n.dataset.section === activeId);
  if (matchingNav && matchingNav !== currentNavTarget) {
    moveNavIndicator(matchingNav);
  }
}

window.addEventListener("scroll", syncActiveSection, { passive: true });
window.addEventListener("resize", () => {
  if (currentNavTarget) moveNavIndicator(currentNavTarget, true);
});

if (typeof ResizeObserver !== "undefined" && pillNav) {
  const ro = new ResizeObserver(() => {
    if (currentNavTarget) moveNavIndicator(currentNavTarget, true);
  });
  ro.observe(pillNav);
}

requestAnimationFrame(() => moveNavIndicator(navItems[0], true));
if (document.fonts && document.fonts.ready) {
  document.fonts.ready.then(() => {
    if (currentNavTarget) moveNavIndicator(currentNavTarget, true);
  });
}

// === Specular Glass Card Pointer Sheen ===
document.querySelectorAll(".glass-card").forEach((card) => {
  card.addEventListener("pointermove", (e) => {
    const rect = card.getBoundingClientRect();
    const x = ((e.clientX - rect.left) / rect.width) * 100;
    const y = ((e.clientY - rect.top) / rect.height) * 100;
    card.style.setProperty("--sheen-x", `${x.toFixed(1)}%`);
    card.style.setProperty("--sheen-y", `${y.toFixed(1)}%`);
  });
});

// === Dynamic Latest Release Version & Size Fetch (with Static Fallback) ===
function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  const mb = bytes / (1024 * 1024);
  return `${mb.toFixed(0)} MB`;
}

function findExeAsset(release) {
  const assets = Array.isArray(release && release.assets) ? release.assets : [];
  return (
    assets.find((a) => a.name && a.name.toLowerCase() === INSTALLER_NAME.toLowerCase()) ||
    assets.find((a) => a.name && a.name.toLowerCase().endsWith(".exe")) ||
    null
  );
}

async function hydrateLatestRelease() {
  const downloadLinks = document.querySelectorAll(".js-download-link");
  const releaseMetaEls = document.querySelectorAll(".js-release-meta");
  const headers = { Accept: "application/vnd.github+json" };

  try {
    let release = null;
    const res = await fetch(RELEASES_API_URL, { headers });

    if (res.ok) {
      release = await res.json();
    } else if (res.status === 404) {
      // Fallback to listing releases (e.g. if only a prerelease exists)
      const listRes = await fetch(ALL_RELEASES_API_URL, { headers });
      if (listRes.ok) {
        const releases = await listRes.json();
        if (Array.isArray(releases)) {
          release =
            releases.find((r) => !r.draft && findExeAsset(r)) ||
            releases.find((r) => !r.draft) ||
            null;
        }
      }

      if (!release) {
        // No published release exists yet — link to Releases page instead of a 404 URL
        downloadLinks.forEach((link) => {
          link.setAttribute("href", RELEASES_PAGE_URL);
          link.removeAttribute("download");
          link.setAttribute("target", "_blank");
          link.setAttribute("rel", "noopener noreferrer");
        });
        return;
      }
    } else {
      return;
    }

    const tag = release.tag_name || "";
    const exeAsset = findExeAsset(release);

    if (exeAsset && exeAsset.browser_download_url) {
      downloadLinks.forEach((link) => {
        link.setAttribute("href", exeAsset.browser_download_url);
        link.setAttribute("download", exeAsset.name || INSTALLER_NAME);
      });
    } else {
      downloadLinks.forEach((link) => {
        link.setAttribute("href", release.html_url || RELEASES_PAGE_URL);
        link.removeAttribute("download");
      });
    }

    const parts = [];
    if (tag) parts.push(tag);
    if (exeAsset && exeAsset.size) parts.push(formatBytes(exeAsset.size));
    parts.push("Offline Engine Bundled");

    if (parts.length > 0) {
      const label = parts.join(" · ");
      releaseMetaEls.forEach((el) => {
        el.textContent = label;
      });
    }
  } catch (_) {
    // Keep clean static fallback URL and label if offline or rate-limited
  }
}

hydrateLatestRelease();
