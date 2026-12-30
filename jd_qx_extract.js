/**
 * 京东 App 设备参数提取（Quantumult X）
 *
 * 作用：拦截京东 App 发往 api.m.jd.com 的明文网关请求，提取账号 + 设备指纹，
 *       拼成青龙 JD_COOKIE 可直接使用的分号配置，通过 $notify 发送通知，长按复制即可。
 *
 * 配置（Quantumult X）：
 *   [rewrite_local]
 *   ^https?:\/\/api\.m\.jd\.com\/(api|client\.action)\? url script-request-body jd_qx_extract.js
 *
 *   [mitm]
 *   hostname = api.m.jd.com
 *
 * 用法：开启 MITM 与重写，打开京东 App → 进「天天挂京豆 / 天天赚 / 东东农场 / weGame」等
 *       任意带 wg-sdk-token 的活动页刷一下，收到通知后复制正文，粘到青龙 JD_COOKIE。
 *
 * 触发条件（全部满足才发通知，缺一项都保持安静）：
 *   - User-Agent 以 jdapp; 开头（iOS/Android 均可）
 *   - 有 pt_key、pt_pin（来自 Cookie）
 *   - 请求体明文中带 uuid、x-api-eid-token（jdd 开头）、wg-sdk-token（jdd01 开头）、
 *     d_brand、d_model、osVersion、build、clientVersion、screen、partner
 *   同一份配置只通知一次；参数变了（重新登录/换设备）才会再次通知。
 */

(function () {
  var CFG_KEY = 'jd_all_in_one_cfg_v1';
  var TITLE = '京东参数已提取（复制正文→青龙 JD_COOKIE）';
  var ua = '';
  var body = '';
  var url = '';
  var headers = {};

  function headerOf(name) {
    var lower = name.toLowerCase();
    if (!headers) return '';
    for (var k in headers) {
      if (Object.prototype.hasOwnProperty.call(headers, k) && k.toLowerCase() === lower) {
        var v = headers[k];
        if (Array.isArray(v)) return String(v.join('; '));
        return String(v == null ? '' : v);
      }
    }
    return '';
  }

  function decodeValue(v) {
    try {
      return decodeURIComponent(String(v).replace(/\+/g, ' '));
    } catch (e) {
      return String(v);
    }
  }

  function parsePairs(text) {
    var out = {};
    if (!text) return out;
    String(text).split('&').forEach(function (pair) {
      if (!pair) return;
      var idx = pair.indexOf('=');
      var k = idx >= 0 ? pair.slice(0, idx) : pair;
      var v = idx >= 0 ? pair.slice(idx + 1) : '';
      out[decodeValue(k)] = decodeValue(v);
    });
    return out;
  }

  function queryOf(u) {
    var q = String(u || '').split('?')[1] || '';
    // 去掉 hash
    q = q.split('#')[0];
    return parsePairs(q);
  }

  function parseBody(b) {
    var text = String(b || '');
    if (!text) return {};
    // 极少数接口 body 是 JSON
    if (text.charAt(0) === '{') {
      try {
        var obj = JSON.parse(text);
        var flat = {};
        for (var k in obj) {
          if (typeof obj[k] !== 'object' || obj[k] === null) flat[k] = String(obj[k]);
        }
        return flat;
      } catch (e) {
        // 继续按表单处理
      }
    }
    return parsePairs(text);
  }

  function pick(form, names) {
    for (var i = 0; i < names.length; i++) {
      var v = form[names[i]];
      if (v != null && String(v).trim() !== '') return String(v).trim();
    }
    return '';
  }

  function getPrefs() {
    if (typeof $prefs !== 'undefined' && $prefs) return $prefs;
    if (typeof $persistentStore !== 'undefined' && $persistentStore) return $persistentStore;
    return null;
  }

  function done() {
    try {
      $done({});
    } catch (e) {
      /* 非 QX 环境 */
    }
  }

  function run() {
    if (typeof $request === 'undefined' || !$request) return done();
    url = String($request.url || '');
    headers = $request.headers || {};
    body = typeof $request.body === 'string' ? $request.body : '';
    ua = headerOf('User-Agent').trim();

    // 只处理京东 App 明文网关请求
    if (!/^jdapp;/i.test(ua)) return done();
    if (!/api\.m\.jd\.com\/(api|client\.action)\?/i.test(url)) return done();

    // 快速排除没有 wg / eid 的请求（绝大多数请求会在这里结束，不解析 body）
    var all = url + '&' + body;
    if (all.indexOf('x-api-eid-token=') < 0 && all.indexOf('wg-sdk-token=') < 0) return done();

    var form = queryOf(url);
    var parsedBody = parseBody(body);
    for (var key in parsedBody) {
      if (Object.prototype.hasOwnProperty.call(parsedBody, key) && (form[key] == null || form[key] === '')) {
        form[key] = parsedBody[key];
      }
    }

    // ext JSON 里偶尔才带 eid/wg，做一次兜底
    if (form.ext) {
      try {
        var ext = JSON.parse(form.ext);
        if (ext && typeof ext === 'object') {
          if (!form['x-api-eid-token'] && ext['x-api-eid-token']) form['x-api-eid-token'] = String(ext['x-api-eid-token']);
          if (!form['wg-sdk-token'] && ext['wg-sdk-token']) form['wg-sdk-token'] = String(ext['wg-sdk-token']);
        }
      } catch (e) {
        /* ext 不是 JSON 就忽略 */
      }
    }

    var cookie = headerOf('Cookie');
    var ptKeyMatch = /(?:^|;\s*)pt_key=([^;]+)/.exec(cookie);
    var ptPinMatch = /(?:^|;\s*)pt_pin=([^;]+)/.exec(cookie);
    var pt_key = ptKeyMatch ? decodeValue(ptKeyMatch[1]).trim() : '';
    var pt_pin = ptPinMatch ? decodeValue(ptPinMatch[1]).trim() : '';

    var uuid = pick(form, ['uuid']);
    var openudid = pick(form, ['openudid']) || uuid;
    var eid = pick(form, ['x-api-eid-token']);
    if (!eid) {
      var eidCookie = /(?:^|;\s*)3AB9D23F7A4B3CSS=([^;]+)/.exec(cookie);
      if (eidCookie) eid = decodeValue(eidCookie[1]).trim();
    }
    var wg = pick(form, ['wg-sdk-token']);
    var dBrand = pick(form, ['d_brand']);
    var dModel = pick(form, ['d_model']);
    var osVersion = pick(form, ['osVersion', 'os_version']);
    var build = pick(form, ['build']);
    var clientVersion = pick(form, ['clientVersion', 'client_version']);
    var screen = pick(form, ['screen']);
    var partner = pick(form, ['partner']);
    var area = pick(form, ['area']);
    var longitude = pick(form, ['longitude', 'lng']);
    var latitude = pick(form, ['latitude', 'lat']);

    // UA 自身也能解析 clientVersion / build，作兜底
    if (!clientVersion) {
      var uaCv = /^jdapp;[^;]*;([^;]+);/i.exec(ua);
      if (uaCv) clientVersion = uaCv[1];
    }
    if (!build) {
      var uaBuild = /appBuild\/(\d+)/i.exec(ua);
      if (uaBuild) build = uaBuild[1];
    }

    // 明文/格式校验，密文或缺失一律跳过
    var ok =
      pt_key &&
      pt_pin &&
      uuid &&
      eid &&
      wg &&
      dBrand &&
      dModel &&
      osVersion &&
      build &&
      clientVersion &&
      screen &&
      partner;
    if (!ok) return done();
    if (!/^jdd/i.test(eid) || eid.length < 100 || eid.length > 400) return done();
    if (!/^jdd01/i.test(wg) || wg.length < 100) return done();
    if (/^R4iS/.test(uuid) || !/^[0-9A-Za-z_-]{16,64}$/.test(uuid)) return done();
    if (!/^\d+$/.test(build)) return done();
    if (!/^[\d.]+$/.test(clientVersion)) return done();
    if (!/^\d{2,4}\*\d{2,4}$/.test(screen)) return done();

    var parts = [
      'pt_key=' + pt_key,
      'pt_pin=' + pt_pin,
      'user-agent=' + ua,
      'uuid=' + uuid,
      'openudid=' + openudid,
      'x-api-eid-token=' + eid,
      'wg-sdk-token=' + wg,
      'd_brand=' + dBrand,
      'd_model=' + dModel,
      'osVersion=' + osVersion,
      'build=' + build,
      'clientVersion=' + clientVersion,
      'screen=' + screen,
      'partner=' + partner,
    ];
    if (area) parts.push('area=' + area);
    if (longitude) parts.push('longitude=' + longitude);
    if (latitude) parts.push('latitude=' + latitude);
    var cfg = parts.join(';');

    var prefs = getPrefs();
    var last = '';
    if (prefs) {
      try {
        last = String(prefs.valueForKey(CFG_KEY) || '');
      } catch (e) {
        last = '';
      }
    }
    if (last === cfg) return done();

    if (prefs) {
      try {
        prefs.setValueForKey(cfg, CFG_KEY);
      } catch (e) {
        /* 写入失败不影响通知 */
      }
    }

    try {
      $notify(TITLE, 'pin=' + pt_pin + '  build=' + build + '  client=' + clientVersion, cfg);
    } catch (e) {
      /* 非 QX 环境 */
    }
    done();
  }

  try {
    run();
  } catch (err) {
    try {
      console.log('jd_qx_extract error: ' + (err && err.stack ? err.stack : err));
    } catch (e) {
      /* ignore */
    }
    done();
  }
})();
