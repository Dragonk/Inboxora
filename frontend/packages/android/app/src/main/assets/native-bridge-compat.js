(function () {
  'use strict';
  try {
    var capacitor = window.Capacitor || {};
    window.Capacitor = capacitor;
    capacitor.isNativePlatform = function () { return true; };
    capacitor.getPlatform = function () { return 'android'; };
    if (typeof capacitor.triggerEvent !== 'function') {
      capacitor.triggerEvent = function (eventName, target, eventData) {
        var receiver = target === 'document' ? document : window;
        var event;
        try {
          event = new CustomEvent(eventName, { detail: eventData });
        } catch (error) {
          event = document.createEvent('CustomEvent');
          event.initCustomEvent(eventName, false, false, eventData);
        }
        receiver.dispatchEvent(event);
        return true;
      };
    }

    var nativeRequests = window.__inboxoraAndroidRequests = window.__inboxoraAndroidRequests || {};
    var nativeMessageHandler = function (event) {
      var response;
      try {
        response = JSON.parse((event && event.data) || '{}');
      } catch (error) {
        return;
      }
      var id = response && response.id;
      if (!id) return;
      var entry = nativeRequests[id];
      if (!entry || typeof entry !== 'object') return;
      delete nativeRequests[id];
      if (response.error) entry.reject(new Error(String(response.error)));
      else entry.resolve(Object.prototype.hasOwnProperty.call(response, 'result') ? response.result : null);
    };
    var attachNativeMessageHandler = function () {
      var bridge = window.InboxoraAndroid;
      if (!bridge || typeof bridge.postMessage !== 'function') return false;
      if (bridge.onmessage !== nativeMessageHandler) {
        try { bridge.onmessage = nativeMessageHandler; } catch (error) {}
      }
      return true;
    };

    var pendingNativeCalls = [];
    var nativeReadyAnnounced = false;
    var announceNativeReady = function () {
      if (nativeReadyAnnounced) return;
      nativeReadyAnnounced = true;
      try {
        window.dispatchEvent(new CustomEvent('inboxora:native-bridge-ready'));
      } catch (error) {
        try {
          var readyEvent = document.createEvent('Event');
          readyEvent.initEvent('inboxora:native-bridge-ready', false, false);
          window.dispatchEvent(readyEvent);
        } catch (ignored) {}
      }
    };
    var sendNativeRequest = function (method, args, fallback) {
      var bridge = window.InboxoraAndroid;
      if (!bridge || typeof bridge.postMessage !== 'function') {
        return Promise.resolve(fallback === undefined ? null : fallback);
      }
      return new Promise(function (resolve, reject) {
        var id = String(Date.now()) + '-' + Math.random().toString(36).slice(2);
        var timer = window.setTimeout(function () {
          if (!nativeRequests[id]) return;
          delete nativeRequests[id];
          reject(new Error('Native request timed out'));
        }, 15000);
        nativeRequests[id] = {
          resolve: function (value) {
            window.clearTimeout(timer);
            resolve(value === undefined ? null : value);
          },
          reject: function (error) {
            window.clearTimeout(timer);
            reject(error instanceof Error ? error : new Error(String(error)));
          },
        };
        try {
          bridge.postMessage(JSON.stringify({ id: id, method: method, args: args || {} }));
        } catch (error) {
          delete nativeRequests[id];
          window.clearTimeout(timer);
          reject(error);
        }
      });
    };
    var flushPendingNativeCalls = function () {
      if (!attachNativeMessageHandler()) return false;
      var queued = pendingNativeCalls;
      pendingNativeCalls = [];
      for (var index = 0; index < queued.length; index += 1) {
        var entry = queued[index];
        sendNativeRequest(entry.method, entry.args, entry.fallback).then(entry.resolve, entry.reject);
      }
      return true;
    };
    var nativeCall = function (method, args, fallback) {
      if (attachNativeMessageHandler()) return sendNativeRequest(method, args, fallback);
      if (attempts >= 100) return Promise.resolve(fallback === undefined ? null : fallback);
      return new Promise(function (resolve, reject) {
        pendingNativeCalls.push({ method: method, args: args, fallback: fallback, resolve: resolve, reject: reject });
      });
    };
    var safeNative = function (method, args, fallback) {
      return nativeCall(method, args, fallback).catch(function () {
        return fallback === undefined ? null : fallback;
      });
    };
    var pluginCall = function (method, args) {
      var plugin = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.InboxoraNative;
      if (!plugin || typeof plugin[method] !== 'function') return Promise.resolve(null);
      try { return Promise.resolve(plugin[method](args || {})).catch(function () { return null; }); }
      catch (error) { return Promise.resolve(null); }
    };

    var native = window.inboxoraNative = window.inboxoraNative || {};
    native.platform = 'android';
    native.__compat = true;
    window.__inboxoraNativeCompat = true;

    native.getLanguage = function () {
      return nativeCall('getLanguage', {}, null)
        .then(function (result) { return result || pluginCall('getLanguage', {}); })
        .catch(function () { return pluginCall('getLanguage', {}); });
    };
    native.setLanguage = function (language) {
      return nativeCall('setLanguage', { language: language }, null)
        .then(function (result) { return result || pluginCall('setLanguage', { language: language }); })
        .catch(function () { return pluginCall('setLanguage', { language: language }); });
    };
    native.getHost = function () {
      return safeNative('getHost', {}, {}).then(function (result) {
        return result && typeof result.host === 'string' ? result.host : null;
      });
    };
    native.saveHost = function (host) {
      return safeNative('saveHost', { host: host }, { host: host }).then(function (result) {
        return (result && result.host) || host;
      });
    };
    native.resetHost = function () {
      return safeNative('resetHost', {}, null);
    };
    native.session = native.session || {};
    native.session.setReady = function (ready) {
      return safeNative('setSessionReady', { ready: !!ready }, null);
    };
    native.badges = native.badges || {};
    native.badges.setUnreadCount = function (count) {
      return safeNative('setUnreadCount', { count: count }, null);
    };

    native.attachments = native.attachments || {};
    native.attachments.download = function (url, filename) {
      var args = { url: url };
      if (filename) args.filename = filename;
      return safeNative('downloadAttachment', args, { queued: false });
    };
    native.attachments.saveBlob = function (blob, filename) {
      if (!blob || typeof blob.arrayBuffer !== 'function') {
        return Promise.reject(new Error('native attachment save unavailable'));
      }
      // Read the blob before allocating a native session so a rejected read
      // never leaves an open media-store stream behind.
      return blob.arrayBuffer().then(function (buffer) {
        return nativeCall('saveAttachmentBegin', {
          filename: filename,
          mimeType: blob.type || 'application/octet-stream',
          size: blob.size || 0,
        }, null).then(function (begin) {
          if (!begin || !begin.id) throw new Error('native attachment save unavailable');
          var bytes = new Uint8Array(buffer);
          var chunkBytes = 384 * 1024;
          var offset = 0;
          var sendNext = function () {
            if (offset >= bytes.length) {
              return nativeCall('saveAttachmentFinish', { id: begin.id }, { ok: false });
            }
            var end = Math.min(offset + chunkBytes, bytes.length);
            var slice = bytes.subarray(offset, end);
            offset = end;
            var binary = '';
            for (var index = 0; index < slice.length; index += 0x8000) {
              binary += String.fromCharCode.apply(null, slice.subarray(index, Math.min(index + 0x8000, slice.length)));
            }
            return nativeCall('saveAttachmentChunk', { id: begin.id, data: window.btoa(binary) }, null).then(sendNext);
          };
          return Promise.resolve(sendNext()).catch(function (error) {
            try { nativeCall('saveAttachmentAbort', { id: begin.id }, null).catch(function () {}); } catch (ignored) {}
            throw error;
          });
        });
      });
    };

    native.updates = native.updates || {};
    native.updates.check = function (verbose) {
      return safeNative('checkForUpdates', { verbose: !!verbose }, {});
    };
    native.updates.installDownloaded = function () {
      return safeNative('installDownloadedUpdate', {}, { installed: false, reason: 'unavailable' });
    };
    native.updates.installAuto = native.updates.installDownloaded;
    native.updates.openDownload = function () {
      return safeNative('openDownloadedUpdate', {}, null);
    };
    native.updates.onStatus = function (callback) {
      if (typeof callback !== 'function') return function () {};
      var handler = function (event) { callback(event.detail); };
      window.addEventListener('inboxora:update-status', handler);
      return function () { window.removeEventListener('inboxora:update-status', handler); };
    };

    native.notifications = native.notifications || {};
    native.notifications.checkPermission = function () {
      return nativeCall('checkNotificationPermission', {}, {})
        .catch(function () { return {}; })
        .then(function (result) {
          var permission = result && result.permission;
          return permission === 'granted' || permission === 'denied' ? permission : 'default';
        });
    };
    native.notifications.requestPermission = function () {
      return nativeCall('requestNotificationPermission', {}, {})
        .catch(function () { return {}; })
        .then(function (result) {
          var permission = result && result.permission;
          return permission === 'granted' || permission === 'denied' ? permission : 'default';
        });
    };
    native.notifications.openSettings = function () {
      return safeNative('openNotificationSettings', {}, { status: 'unavailable' });
    };
    native.notifications.showNewMail = function (notification) {
      return safeNative('showNewMail', notification || {}, null);
    };
    native.notifications.getStatus = function () {
      return safeNative('getPushStatus', {}, { status: 'unavailable' });
    };
    native.notifications.register = function () {
      return safeNative('registerPush', {}, { status: 'unavailable' });
    };
    native.notifications.clear = function () {
      return safeNative('clearPush', {}, { status: 'unavailable' });
    };
    native.notifications.openLiveChannelSettings = function () {
      return safeNative('openLiveChannelSettings', {}, { opened: false });
    };
    native.notifications.cancelMessageNotifications = function (messageIds) {
      return safeNative('cancelMessageNotifications', { messageIds: messageIds || [] }, {});
    };
    native.notifications.syncReminders = function () {
      return safeNative('syncReminders', {}, { scheduled: 0 });
    };
    native.notifications.getReminderStatus = function () {
      return safeNative('getReminderStatus', {}, {
        exactAlarmsGranted: true,
        remindersScheduled: 0,
        batteryOptimized: true,
        live: 'unavailable',
      });
    };
    native.notifications.requestExactAlarmPermission = function () {
      return safeNative('requestExactAlarmPermission', {}, { granted: true });
    };
    native.notifications.requestIgnoreBatteryOptimizations = function () {
      return safeNative('requestIgnoreBatteryOptimizations', {}, { ignored: false });
    };

    native.actions = native.actions || {};
    native.actions.getPending = function () {
      return safeNative('getPendingActions', {}, {}).then(function (result) {
        return result && Array.isArray(result.actions) ? result.actions : [];
      });
    };
    native.actions.getPendingOpenMessage = function () {
      return nativeCall('getPendingOpenMessage', {}, null)
        .then(function (result) {
          return result && typeof result.messageId === 'string' && result.messageId ? result : null;
        })
        .catch(function () { return null; });
    };
    native.actions.ackPendingOpenMessage = function (messageId) {
      return safeNative('ackPendingOpenMessage', { messageId: messageId }, null);
    };
    native.actions.ack = function (id) {
      return safeNative('ackAction', { id: id }, null);
    };
    native.actions.onAction = function (callback) {
      if (typeof callback !== 'function') return function () {};
      var handler = function (event) { callback(event.detail); };
      window.addEventListener('inboxora:native-action', handler);
      return function () { window.removeEventListener('inboxora:native-action', handler); };
    };

    var attachedAtStart = flushPendingNativeCalls();
    if (attachedAtStart) announceNativeReady();
    var attempts = 0;
    var attachTimer = window.setInterval(function () {
      attempts += 1;
      var attached = flushPendingNativeCalls();
      if (attached) announceNativeReady();
      if (attached || attempts >= 100) {
        if (!attached) {
          var timedOut = pendingNativeCalls;
          pendingNativeCalls = [];
          for (var index = 0; index < timedOut.length; index += 1) {
            var entry = timedOut[index];
            entry.resolve(entry.fallback === undefined ? null : entry.fallback);
          }
        }
        window.clearInterval(attachTimer);
      }
    }, 50);
  } catch (error) {}
})();
