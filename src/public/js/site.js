// Scroll-triggered reveal for cards/highlights. Respects reduced-motion —
// when that's set we skip the observer entirely so everything just shows.
(function () {
  var prefersReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  var targets = document.querySelectorAll('.card, .highlight-item, .card-location');
  if (!targets.length) return;

  if (prefersReducedMotion || !('IntersectionObserver' in window)) {
    targets.forEach(function (el) { el.classList.add('is-visible'); });
    return;
  }

  targets.forEach(function (el, i) {
    el.classList.add('reveal-on-scroll');
    el.style.transitionDelay = (i % 3) * 80 + 'ms';
  });

  var observer = new IntersectionObserver(
    function (entries) {
      entries.forEach(function (entry) {
        if (entry.isIntersecting) {
          entry.target.classList.add('is-visible');
          observer.unobserve(entry.target);
        }
      });
    },
    { threshold: 0.15, rootMargin: '0px 0px -40px 0px' }
  );

  targets.forEach(function (el) { observer.observe(el); });
})();

// Form bot check (src/utils/formGuard.js): once someone actually uses a form
// (clicks, taps or types in it), mark it as filled in by a person's browser.
(function () {
  function mark(e) {
    var f = e.target && (e.target.form || (e.target.closest && e.target.closest('form')));
    if (!f) return;
    var ft = f.querySelector('input[name="ft"]'), fj = f.querySelector('input[name="fj"]');
    if (ft && fj && !fj.value) fj.value = 'h' + ft.value.split('.')[0];
  }
  ['focusin', 'pointerdown', 'keydown'].forEach(function (t) { document.addEventListener(t, mark, true); });
})();
