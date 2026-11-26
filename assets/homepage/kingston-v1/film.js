document.querySelectorAll('.ks-frame').forEach(frame => {
  const video = frame.querySelector('video');
  const play = frame.querySelector('button');
  function showCover() { video.controls = false; play.hidden = false; }
  showCover();
  play.addEventListener('click', async () => {
    play.hidden = true;
    video.controls = true;
    try { await video.play(); video.focus(); }
    catch { video.controls = true; }
  });
  video.addEventListener('ended', () => { video.load(); showCover(); play.focus({preventScroll:true}); });
});
