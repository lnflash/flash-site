(() => {
  const launcher = document.querySelector('#flash-chat-launcher');
  const inline = document.querySelector('.support-chat');
  const status = document.querySelector('#support-status');
  const badge = document.querySelector('#flash-chat-badge');
  let pending = false;
  let timer;
  let script;
  let opener;

  function failed() {
    if (!pending) return;
    clearTimeout(timer);
    pending = false;
    inline.removeAttribute('aria-busy');
    if (opener === launcher) status.scrollIntoView({block:'center'});
    status.textContent = 'Chat couldn’t connect. You can try again, email us or use WhatsApp.';
  }
  function openReady() {
    clearTimeout(timer);
    pending = false;
    inline.removeAttribute('aria-busy');
    status.textContent = '';
    window.$chatwoot.toggle('open');
    badge.style.display = 'none';
  }
  function openChat(event) {
    opener = event.currentTarget;
    if (window.$chatwoot?.hasLoaded) return openReady();
    if (pending) return;
    pending = true;
    status.textContent = 'Opening chat…';
    inline.setAttribute('aria-busy','true');
    timer = setTimeout(failed, 12000);
    if (script) return;
    const host = launcher.dataset.host;
    window.chatwootSettings = {position:'right',hideMessageBubble:true};
    script = document.createElement('script');
    script.src = host + '/packs/js/sdk.js';
    script.onload = () => window.chatwootSDK.run({websiteToken:launcher.dataset.inbox,baseUrl:host});
    script.onerror = () => {script.remove();script = null;failed()};
    document.head.append(script);
  }
  inline.hidden = false;
  launcher.hidden = false;
  inline.addEventListener('click',openChat);
  launcher.addEventListener('click',openChat);
  window.addEventListener('chatwoot:ready',()=>{if(pending) openReady()});
  window.addEventListener('chatwoot:opened',()=>document.body.classList.add('support-open'));
  window.addEventListener('chatwoot:closed',()=>{
    document.body.classList.remove('support-open');
    (launcher.hidden ? inline : opener)?.focus({preventScroll:true});
  });
  window.addEventListener('chatwoot:on-unread-message-count-changed',event=>{
    const count = event.detail?.unreadMessageCount || 0;
    badge.textContent = count > 9 ? '9+' : String(count);
    badge.style.display = count ? 'flex' : 'none';
  });
  new IntersectionObserver(([entry])=>{
    launcher.hidden = entry.intersectionRatio > .5;
  },{threshold:[0,.5,1]}).observe(inline);
})();
