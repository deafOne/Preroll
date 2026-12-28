/* Preroll.org GA4 site-wide analytics
 * Set GA_MEASUREMENT_ID to the G-XXXXXXXXXX value from your GA4 Web data stream.
 * No analytics tag or cookies load until the visitor accepts analytics cookies.
 */
(function () {
  'use strict';
  var GA_MEASUREMENT_ID = 'G-REPLACE_WITH_PREROLL_MEASUREMENT_ID';
  var CONSENT_KEY = 'preroll_analytics_consent_v1';
  var loaded = false;

  function consentValue() {
    try { return localStorage.getItem(CONSENT_KEY); } catch (_) { return null; }
  }
  function sendConsent(granted) {
    window.dataLayer = window.dataLayer || [];
    function gtag(){ window.dataLayer.push(arguments); }
    window.gtag = window.gtag || gtag;
    gtag('consent', 'update', {
      analytics_storage: granted ? 'granted' : 'denied',
      ad_storage: 'denied',
      ad_user_data: 'denied',
      ad_personalization: 'denied',
      functionality_storage: 'granted',
      security_storage: 'granted'
    });
  }
  function track(name, params) {
    if (!loaded || typeof window.gtag !== 'function') return;
    window.gtag('event', name, params || {});
  }
  function loadTag() {
    if (loaded || !/^G-[A-Z0-9]+$/.test(GA_MEASUREMENT_ID)) return;
    loaded = true;
    window.dataLayer = window.dataLayer || [];
    window.gtag = window.gtag || function(){ window.dataLayer.push(arguments); };
    window.gtag('js', new Date());
    window.gtag('config', GA_MEASUREMENT_ID, {
      send_page_view: false,
      allow_google_signals: false,
      page_location: window.location.href,
      page_title: document.title
    });
    var tag = document.createElement('script');
    tag.async = true;
    tag.src = 'https://www.googletagmanager.com/gtag/js?id=' + encodeURIComponent(GA_MEASUREMENT_ID);
    document.head.appendChild(tag);
    track('page_view', { page_title: document.title, page_location: location.href, page_path: location.pathname });
  }
  function remember(granted) {
    try { localStorage.setItem(CONSENT_KEY, granted ? 'granted' : 'denied'); } catch (_) {}
    sendConsent(granted);
    if (granted) loadTag();
    var banner = document.getElementById('pr-analytics-consent');
    if (banner) banner.remove();
  }
  function showBanner() {
    if (consentValue() !== null || document.getElementById('pr-analytics-consent')) return;
    var banner = document.createElement('aside');
    banner.id = 'pr-analytics-consent';
    banner.setAttribute('role', 'dialog');
    banner.setAttribute('aria-label', 'Analytics privacy choices');
    banner.style.cssText = 'position:fixed;z-index:2147483000;left:16px;right:16px;bottom:16px;max-width:760px;margin:auto;padding:18px 20px;background:#111b18;color:#f5f7f5;border:1px solid #496458;border-radius:14px;box-shadow:0 12px 40px #0008;font:14px/1.5 system-ui,sans-serif;display:flex;gap:16px;align-items:center;justify-content:space-between;flex-wrap:wrap';
    var copy = document.createElement('div');
    copy.style.cssText = 'flex:1 1 300px';
    copy.innerHTML = '<strong style="display:block;margin-bottom:4px;font-size:15px">Help improve Preroll</strong><span>Allow anonymous Google Analytics measurement of page views and site interactions. You can reject analytics and still use the site.</span>';
    var actions = document.createElement('div');
    actions.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap';
    function makeButton(label, granted, primary) {
      var button = document.createElement('button');
      button.type = 'button';
      button.textContent = label;
      button.style.cssText = 'border:1px solid ' + (primary ? '#b5d6c3' : '#81958b') + ';border-radius:8px;padding:9px 13px;background:' + (primary ? '#b5d6c3' : 'transparent') + ';color:' + (primary ? '#102018' : '#fff') + ';font-weight:700;cursor:pointer';
      button.addEventListener('click', function(){ remember(granted); });
      return button;
    }
    actions.appendChild(makeButton('Reject analytics', false, false));
    actions.appendChild(makeButton('Accept analytics', true, true));
    banner.appendChild(copy);
    banner.appendChild(actions);
    document.body.appendChild(banner);
  }
  function setupEvents() {
    document.addEventListener('click', function (event) {
      var el = event.target && event.target.closest ? event.target.closest('a,button,[data-ga-event]') : null;
      if (!el) return;
      var custom = el.getAttribute('data-ga-event');
      if (custom) {
        track(custom, { element_text: (el.getAttribute('data-ga-label') || el.textContent || '').trim().slice(0, 80) });
        return;
      }
      if (el.matches('a')) {
        var href = el.getAttribute('href') || '';
        var url;
        try { url = new URL(href, location.href); } catch (_) { return; }
        var label = (el.getAttribute('aria-label') || el.textContent || '').trim().slice(0, 80);
        if (url.protocol === 'mailto:' || url.protocol === 'tel:') {
          track('contact_click', { contact_type: url.protocol.slice(0, -1), link_text: label });
        } else if (url.origin !== location.origin) {
          track('outbound_click', { link_url: url.href, link_domain: url.hostname, link_text: label });
        } else {
          track('internal_link_click', { link_url: url.pathname + url.search + url.hash, link_text: label });
        }
      } else if (el.matches('button')) {
        var text = (el.getAttribute('aria-label') || el.textContent || '').trim().slice(0, 80);
        if (text) track('button_click', { button_text: text });
      }
    }, true);
    document.addEventListener('submit', function (event) {
      var form = event.target;
      if (!form || form.tagName !== 'FORM') return;
      var id = form.id || form.getAttribute('name') || form.getAttribute('role') || 'unnamed_form';
      track('form_submit', { form_id: String(id).slice(0, 60) });
    }, true);
    document.addEventListener('change', function (event) {
      var el = event.target;
      if (el && (el.matches('select') || el.matches('input[type=search]'))) {
        track('site_filter', { control_type: el.type || el.tagName.toLowerCase(), control_id: (el.id || 'filter').slice(0, 60) });
      }
    }, true);
    window.addEventListener('hashchange', function () {
      track('page_view', { page_title: document.title, page_location: location.href, page_path: location.pathname });
    });
    var pushState = history.pushState;
    history.pushState = function () {
      var result = pushState.apply(this, arguments);
      track('page_view', { page_title: document.title, page_location: location.href, page_path: location.pathname });
      return result;
    };
  }
  function init() {
    if (!/^G-[A-Z0-9]+$/.test(GA_MEASUREMENT_ID)) {
      console.warn('[Preroll Analytics] Add the GA4 Measurement ID to analytics.js before enabling tracking.');
      return;
    }
    sendConsent(consentValue() === 'granted');
    if (consentValue() === 'granted') loadTag();
    else if (consentValue() === null) showBanner();
    setupEvents();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();
})();
