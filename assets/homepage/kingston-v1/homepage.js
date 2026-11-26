(() => {
  // The shared header is inserted by the site's component loader.
  document.querySelectorAll('.nav-cta').forEach(link => {
    if (!link.textContent.includes('Get Flash')) return;
    const arrow = document.createElement('span');
    arrow.className = 'cta-cap';
    arrow.setAttribute('aria-hidden', 'true');
    arrow.textContent = '↗';
    link.replaceChildren('Get Flash ', arrow);
  });
  const reduce = matchMedia('(prefers-reduced-motion: reduce)');
  const film = document.querySelector('#kingston-film');
  const video = film.querySelector('video');
  const cover = film.querySelector('.ks-play');
  const chapters = [
    { name: 'The studio', start: 0, thumb: 'studio' },
    { name: 'Getting paid', start: 5.625, thumb: 'payment' },
    { name: 'Lunch', start: 15.08, thumb: 'lunch' }
  ];
  const index = document.createElement('div');
  index.className = 'reel-index';
  index.setAttribute('role', 'group');
  index.setAttribute('aria-label', 'Film chapters');
  const clamp = n => Math.min(1, Math.max(0, n));
  let pendingStart = null;
  video.addEventListener('loadedmetadata', () => {
    if (pendingStart !== null) { video.currentTime = pendingStart; pendingStart = null; }
  });
  const buttons = chapters.map(({ name, start, thumb }) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = name;
    button.setAttribute('aria-label', 'Play chapter: ' + name);
    const image = new Image();
    image.className = 'reel-thumb';
    image.alt = '';
    image.src = '/assets/homepage/kingston-v1/media/chapter-' + thumb + '.jpg';
    button.append(image);
    button.addEventListener('click', () => {
      cover.hidden = true;
      video.controls = true;
      if (video.readyState > 0) video.currentTime = start;
      else pendingStart = start;
      video.play().catch(() => { video.controls = true; });
    });
    index.append(button);
    return button;
  });
  film.append(index);
  function showTime() {
    chapters.forEach(({ start }, i) => {
      const end = chapters[i + 1]?.start ?? (video.duration || 28.958);
      const current = video.currentTime;
      buttons[i].style.setProperty('--played', clamp((current - start) / (end - start)));
      if (current >= start && current < end && cover.hidden) buttons[i].setAttribute('aria-current','step');
      else buttons[i].removeAttribute('aria-current');
    });
  }
  ['timeupdate','seeked','play','emptied','ended'].forEach(event => video.addEventListener(event, showTime));

  const card = document.querySelector('.account-card');
  const values = [...card.querySelectorAll('.account-field-val')];
  const reels = [];
  values.forEach((value, row) => {
    const text = value.textContent;
    const accessible = document.createElement('span');
    accessible.className = 'digit-original';
    accessible.textContent = text;
    const face = document.createElement('span');
    face.className = 'digit-face';
    face.setAttribute('aria-hidden','true');
    let column = 0;
    for (const char of text) {
      if (!/\d/.test(char)) { face.append(char); continue; }
      const wheel = document.createElement('span');
      wheel.className = 'digit-wheel';
      const strip = document.createElement('span');
      strip.className = 'digit-strip';
      const steps = 7 + column % 4;
      for (let step = 0; step <= steps; step++) {
        const digit = document.createElement('span');
        digit.textContent = (Number(char) - steps + step + 10) % 10;
        strip.append(digit);
      }
      wheel.append(strip);
      face.append(wheel);
      reels.push({strip, steps, delay:(row * .08 + column * .012)});
      column++;
    }
    value.replaceChildren(accessible,face);
  });

  const terminal = document.querySelector('.dev-terminal');
  const query = terminal.querySelector('.dev-query');
  const code = query.textContent;
  const spoken = document.createElement('code');
  spoken.className = 'digit-original';
  spoken.textContent = code;
  query.before(spoken);
  query.setAttribute('aria-hidden','true');
  const run = terminal.querySelector('.dev-run');
  run.hidden = false;
  let replayFrame = 0;
  let replayOverride = false;
  let previousDigits = -1;
  let previousQuery = -1;
  let scrollFrame = 0;

  function progress(element) {
    // Roll from the lower edge to just above the middle of the viewport.
    const top = element.getBoundingClientRect().top;
    return clamp((innerHeight * .88 - top) / (innerHeight * .36));
  }
  function writeQuery(progress) {
    const length = Math.floor(code.length * progress);
    if (length === previousQuery) return;
    previousQuery = length;
    query.textContent = code.slice(0,length);
    terminal.classList.toggle('running',length < code.length);
    terminal.classList.toggle('answered',length === code.length);
  }
  function draw() {
    scrollFrame = 0;
    const digits = reduce.matches ? 1 : progress(values[0]);
    if (digits !== previousDigits) {
      previousDigits = digits;
      for (const {strip,steps,delay} of reels) {
        const position = clamp((digits - delay) / (1-delay));
        strip.style.transform = 'translateY(-' + (position * steps * 100 / (steps+1)) + '%)';
      }
    }
    const typing = reduce.matches ? 1 : progress(query);
    if (typing === 0) replayOverride = false;
    if (!replayOverride) writeQuery(typing);
  }
  function scheduleDraw() {
    if (!scrollFrame) scrollFrame = requestAnimationFrame(draw);
  }
  run.addEventListener('click',()=>{
    cancelAnimationFrame(replayFrame);
    replayOverride = true;
    const start = performance.now();
    function replay(now) {
      const amount = reduce.matches ? 1 : clamp((now-start)/1200);
      writeQuery(amount);
      if (amount < 1 && replayOverride) replayFrame = requestAnimationFrame(replay);
    }
    replay(start);
  });
  addEventListener('scroll',scheduleDraw,{passive:true});
  addEventListener('resize',scheduleDraw);
  addEventListener('pageshow',scheduleDraw);
  reduce.addEventListener('change',()=>{
    cancelAnimationFrame(replayFrame);
    replayOverride = false;
    scheduleDraw();
  });
  document.fonts.ready.then(scheduleDraw);
  draw();
  const entrance = new IntersectionObserver(entries => {
    for (const entry of entries) if (entry.isIntersecting) {
      if (!reduce.matches) entry.target.classList.add('motion-enter');
      entrance.unobserve(entry.target);
    }
  }, {threshold:.15});
  document.querySelectorAll('.accounts-cta,.merchant-card').forEach(el => entrance.observe(el));
})();
