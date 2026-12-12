/*
 * «Хвост Рядом» — подписка на Web Push из интерфейса.
 *
 * Зачем: чтобы сообщение от друга приходило на телефон, даже когда приложение
 * закрыто, а не только пока открыта страница. Это стандарт Web Push:
 * браузер сам держит соединение с push-сервисом и будит service worker.
 *
 * Что делает модуль:
 *  - спрашивает разрешение на уведомления (только по действию человека);
 *  - подписывается через PushManager на ключ VAPID с сервера;
 *  - сохраняет подписку на сервере (endpoint + ключи шифрования);
 *  - при выходе из аккаунта отписывается, чтобы чужие сообщения не приходили.
 *
 * Приватность: подписка — это адрес доставки устройства, персональных данных
 * в ней нет. Текст уведомления отправляет наш сервер по протоколу Web Push в
 * зашифрованном виде; push-сервис браузера видит только адрес и время.
 * Никаких сторонних SDK и трекеров не используется.
 */
(() => {
  'use strict';

  const T = () => window.TailApp;
  const UI = () => window.TailUi;

  /** Поддержка на устройстве: iOS требует установки PWA на главный экран (16.4+). */
  function support() {
    const has = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
    if (!has) return { ok: false, reason: 'Браузер не поддерживает push-уведомления' };
    // iOS Safari вне установленного приложения push не отдаёт
    const ios = /iPad|iPhone|iPod/.test(navigator.userAgent)
      || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    const standalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
    if (ios && !standalone) {
      return { ok: false, ios: true, reason: 'На iPhone добавьте приложение на главный экран — иначе iOS не присылает пуши' };
    }
    return { ok: true };
  }

  function urlBase64ToUint8Array(base64String) {
    const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
    const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
    const raw = atob(base64);
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  }

  async function registration() {
    if (!('serviceWorker' in navigator)) return null;
    try {
      return await navigator.serviceWorker.ready;
    } catch (e) {
      return null;
    }
  }

  async function current() {
    const reg = await registration();
    if (!reg || !reg.pushManager) return null;
    try {
      return await reg.pushManager.getSubscription();
    } catch (e) {
      return null;
    }
  }

  /** Сохранить подписку на сервере (её видят только наш сервер и аккаунт). */
  async function savePushSubscription(sub) {
    const app = T();
    if (!sub) return false;
    try {
      await app.API.pushSubscribe(sub.toJSON ? sub.toJSON() : sub);
      return true;
    } catch (e) {
      return false;
    }
  }

  /**
   * Главное действие: включить пуши.
   * Разрешение спрашиваем только здесь — по нажатию кнопки, без всплывашек
   * при загрузке страницы (иначе браузеры банят такие запросы).
   */
  async function enable() {
    const app = T();
    const st = support();
    if (!st.ok) {
      app.toast(st.reason, { icon: 'warn', kind: 'warn', time: 7000 });
      render();
      return false;
    }
    if (!app.relay.owner) {
      if (UI() && UI().openPeople) UI().openPeople(() => enable());
      else app.openAccount();
      return false;
    }
    if (app.pushPermission() === 'denied') {
      app.toast('Уведомления запрещены в настройках браузера — разрешите их для этого сайта', { icon: 'warn', kind: 'warn', time: 7000 });
      render();
      return false;
    }
    let permission = app.pushPermission();
    if (permission !== 'granted') {
      try {
        permission = await Notification.requestPermission();
      } catch (e) {
        permission = 'denied';
      }
    }
    if (permission !== 'granted') {
      app.toast('Без разрешения система не покажет уведомление о сообщении', { icon: 'warn', kind: 'warn' });
      render();
      return false;
    }
    try {
      const key = await app.API.pushKey();
      if (!key.enabled) {
        app.toast(key.reason ? 'Сервер не отправляет пуши: ' + key.reason : 'Пуши на сервере отключены', { icon: 'warn', kind: 'warn' });
        render();
        return false;
      }
      const reg = await registration();
      if (!reg) throw new Error('service worker не готов');
      let sub = await reg.pushManager.getSubscription();
      if (!sub) {
        sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(key.key),
        });
      }
      const saved = await savePushSubscription(sub);
      app.S.settings.push = true;
      if (app.S.store) app.S.store.save();
      app.toast(saved
        ? 'Уведомления включены — сообщения придут, даже если приложение закрыто'
        : 'Подписка создана, но сервер её не сохранил — попробуйте ещё раз', { icon: saved ? 'check' : 'warn', kind: saved ? 'ok' : 'warn' });
      render();
      return saved;
    } catch (e) {
      app.toast('Не удалось включить уведомления: ' + (e.message || 'ошибка браузера'), { icon: 'warn', kind: 'warn', time: 7000 });
      render();
      return false;
    }
  }

  /** Отписаться от пушей (выход из аккаунта, отключение в настройках). */
  async function disable(opts) {
    const app = T();
    const o = Object.assign({ silent: false }, opts || {});
    const sub = await current();
    if (sub) {
      try { await app.API.pushUnsubscribe(sub.endpoint); } catch (e) {}
      try { await sub.unsubscribe(); } catch (e) {}
    } else {
      try { await app.API.pushUnsubscribe(); } catch (e) {}
    }
    app.S.settings.push = false;
    if (app.S.store) app.S.store.save();
    render();
    if (!o.silent) app.toast('Уведомления выключены', { icon: 'bell' });
  }

  /** Переключатель в настройках. */
  async function toggle() {
    if (await current() && T().pushPermission() === 'granted') return disable();
    return enable();
  }

  /**
   * Пуши на этом устройстве действительно работают: есть подписка и разрешение.
   * По этому признаку интерфейс решает, показывать ли настройку в окне
   * уведомлений — включённую настройку второй раз не показываем.
   */
  async function enabled() {
    const app = T();
    if (!support().ok) return false;
    if (app.pushPermission() !== 'granted') return false;
    return !!(await current());
  }

  /** Текст состояния под кнопкой: честно, без «включено» при отказе. */
  function stateText() {
    const app = T();
    const st = support();
    if (!st.ok) return st.reason;
    if (!app.relay.owner) return 'нужен вход в аккаунт';
    const perm = app.pushPermission();
    if (perm === 'denied') return 'запрещены в настройках браузера';
    if (perm !== 'granted') return 'разрешение ещё не выдано — нажмите';
    return 'включены: сообщения придут и при закрытом приложении';
  }

  async function render() {
    const app = T();
    const has = await enabled();
    // настройку уведомлений дублируем в окне уведомлений (колокольчик), но
    // только пока пуши не включены: включённая настройка там не нужна
    renderAlertsToggle(has);
    // две точки входа: настройки приложения и карточка аккаунта
    const pairs = [
      ['btn-enable-push', 'btn-enable-push-text', 'push-state'],
      ['btn-acc-push', 'btn-acc-push-text', 'acc-push-state'],
    ];
    pairs.forEach(([btnId, textId, stateId]) => {
      const btn = document.getElementById(btnId);
      const text = document.getElementById(textId);
      const state = document.getElementById(stateId);
      if (text) text.textContent = has ? 'Выключить уведомления' : 'Включить уведомления';
      if (btn) btn.classList.toggle('on', has);
      if (state) state.textContent = stateText();
    });
  }

  /**
   * Баннер «включить уведомления» в окне уведомлений. Показываем ровно в тех
   * случаях, когда человеку есть что включить:
   *  - он вошёл (гостю пуши не нужны, ему сначала аккаунт);
   *  - устройство умеет пуши, разрешение не запрещено навсегда;
   *  - пуши ещё не включены (включённые — не показываем совсем).
   * Причина, по которой включить нельзя (iPhone без установки, запрет в
   * браузере), пишется текстом — иначе кнопка просто молчит.
   */
  function renderAlertsToggle(has) {
    const box = document.getElementById('alerts-push');
    if (!box) return;
    const app = T();
    const st = support();
    const perm = app.pushPermission();
    const allowed = !!app.relay.owner && st.ok && perm !== 'denied';
    const show = allowed && !has;
    box.classList.toggle('hidden', !show);
    if (!show) return;
    const note = document.getElementById('alerts-push-note');
    const turn = document.getElementById('alerts-push-turn');
    if (turn) turn.textContent = perm === 'granted' ? 'Подписать' : 'Включить';
    if (note) {
      note.textContent = perm === 'granted'
        ? 'Разрешение уже выдано — осталось подписать это устройство'
        : 'Сейчас сообщения видны только здесь, внутри приложения';
    }
  }

  function toggleFromAlerts() {
    const app = T();
    if (!app.relay.owner) {
      app.toast('Войдите в аккаунт — уведомления привязаны к нему', { icon: 'lock', kind: 'warn' });
      return;
    }
    // поддержка/запрет уже объяснены текстом баннера — здесь просто пробуем
    if (!support().ok || app.pushPermission() === 'denied') {
      app.toast(stateText(), { icon: 'warn', kind: 'warn', time: 7000 });
      return;
    }
    enable().then(() => render());
  }

  // подписка могла быть создана раньше — сверяем её с сервером при входе
  async function syncOnLogin() {
    const app = T();
    if (!app.relay.owner || app.pushPermission() !== 'granted') return false;
    const sub = await current();
    if (!sub) return false;
    return savePushSubscription(sub);
  }

  window.TailPush = { support, enable, disable, toggle, render, current, enabled, savePushSubscription, syncOnLogin };

  document.addEventListener('DOMContentLoaded', () => {
    const btn = document.getElementById('btn-enable-push');
    if (btn) btn.addEventListener('click', () => toggle());
    const inAlerts = document.getElementById('alerts-push-turn');
    if (inAlerts) inAlerts.addEventListener('click', toggleFromAlerts);
    render();
  });
})();
