/**
 * 京东 App 设备参数提取（Quantumult X）v3
 *
 * 作用：拦截 iPhone 上京东 App 发往 api.m.jd.com 的网关请求，提取账号 + 设备指纹 + 定位，
 * 拼成青龙 JD_COOKIE 能直接用的分号配置串，通过 $notify 发通知，长按复制正文即可。
 *
 * 配置（Quantumult X）：
 * [rewrite_local]
 * ^https?:\/\/api\.m\.jd\.com\/(api|client\.action)\? url script-request-body jd_qx_extract.js
 *
 * [mitm]
 * hostname = api.m.jd.com
 *
 * 用法：开启 MITM 与重写，打开京东 App → 进「天天挂京豆 / 天天赚 / 东东农场 / weGame / 生活」等
 * 任意带 x-api-eid-token 或 wg-sdk-token 的活动页刷一下，收到通知后长按复制正文，粘到青龙 JD_COOKIE。
 * 第一次抓全量参数后仓库会自动把设备信息写进 cache/accounts/<pt_pin>.json 并把 JD_COOKIE 收成
 * 只有 pt_key 和 pt_pin；以后换号或 pt_key 失效，通知里复制新串整条替换即可。
 *
 * 解决的点：
 * 1. 解析 Referer 里的 tttparams（带二进制前缀的 base64 JSON，含干扰码重试），补出
 *    area / longitude / latitude，守护豆田 jd_shdt.py 强依赖这三项。
 * 2. wg-sdk-token 缺失时也发通知（副标题标 wg=无），其余脚本不受影响；有就带上。
 * 3. build / clientVersion 从 UA 兜底，screen / partner 缺失不卡整条配置。
 * 4. 快速排除同时认 Cookie 里的 3AB9D23F7A4B3CSS（eid 兜底来源）。
 * 5. 同一份配置只通知一次，参数变了才再次通知（$prefs 记住上次结果）。
 */

(function () {
  var CFG_KEY = 'jd_all_in_one_cfg_v3';
  var TITLE = '京东参数已提取（长按复制正文→青龙 JD_COOKIE）';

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

  // 只做百分号解码，不把 + 当空格（tttparams 的 base64 里 + 是有效字符）。
  function decodeRaw(v) {
    try {
      return decodeURIComponent(String(v));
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
    q = q.split('#')[0];
    return parsePairs(q);
  }

  function parseBody(b) {
    var text = String(b || '');
    if (!text) return {};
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

  // tttparams 是带二进制前缀的 base64 JSON，干扰码会让末尾变成非法 JSON，逐次砍掉最后一个字段重试。
  function decodeTttJson(raw) {
    var marker = String(raw || '').indexOf('eyJ');
    if (marker < 0) return null;
    raw = raw.slice(marker % 4);
    raw = raw.replace(/\s+/g, '').replace(/=+$/, '');
    if (raw.length % 4 === 1) raw = raw.slice(0, -1);
    while (raw.length % 4) raw += '=';
    var bin = '';
    try {
      bin = atob(raw);
    } catch (e) {
      return null;
    }
    var s = bin.indexOf('{');
    var e2 = bin.lastIndexOf('}');
    if (s < 0 || e2 <= s) return null;
    var text = bin.slice(s, e2 + 1);
    for (var i = 0; i < 4; i++) {
      try {
        var obj = JSON.parse(text);
        return obj && typeof obj === 'object' ? obj : null;
      } catch (err) {
        var cut = text.lastIndexOf(',');
        if (cut <= 0) return null;
        text = text.slice(0, cut) + '}';
      }
    }
    return null;
  }

  function locationFromReferer(ref) {
    var found = {};
    var plain = decodeRaw(ref || '');
    var m = /tttparams=([^&#\s]+)/.exec(plain);
    if (!m) return found;
    var raw = decodeRaw(m[1]);
    var data = decodeTttJson(raw);
    if (!data) {
      // 新包在 base64 倒数第二个字符插了一位干扰码，去掉再解。
      var st = raw.replace(/=+$/, '');
      if (st.length >= 2) data = decodeTttJson(st.slice(0, -2) + st.slice(-1));
    }
    if (!data) return found;
    var areaKeys = ['gps_area', 'un_area', 'lbsArea', 'area'];
    for (var i = 0; i < areaKeys.length; i++) {
      var v = String(data[areaKeys[i]] || '');
      if (/^\d{1,4}(?:_\d{1,7}){2,3}$/.test(v)) {
        found.area = v;
        break;
      }
    }
    var lng = String(data.lng == null ? '' : data.lng);
    var lat = String(data.lat == null ? '' : data.lat);
    if (/^-?\d{1,3}\.\d+$/.test(lng) && /^-?\d{1,3}\.\d+$/.test(lat)) {
      found.longitude = lng;
      found.latitude = lat;
    }
    return found;
  }

  function isCoordinate(v) {
    return /^-?\d{1,3}\.\d+$/.test(String(v || ''));
  }

  function isArea(v) {
    return /^\d{1,4}(?:_\d{1,7}){2,3}$/.test(String(v || ''));
  }

  function run() {
    if (typeof $request === 'undefined' || !$request) return done();
    url = String($request.url || '');
    headers = $request.headers || {};
    body = typeof $request.body === 'string' ? $request.body : '';
    ua = headerOf('User-Agent').trim();

    // 只处理 iPhone 京东 App 的明文网关请求
    if (!/^jdapp;iPhone;/i.test(ua)) return done();
    if (!/api\.m\.jd\.com\/(api|client\.action)\?/i.test(url)) return done();

    var cookie = headerOf('Cookie');
    var all = url + '&' + body;

    // 快速排除：既没有 eid / wg，也不带 3AB9D23F7A4B3CSS 的请求不解析 body
    if (
      all.indexOf('x-api-eid-token=') < 0 &&
      all.indexOf('wg-sdk-token=') < 0 &&
      cookie.indexOf('3AB9D23F7A4B3CSS=') < 0
    ) {
      return done();
    }

    var form = queryOf(url);
    var parsedBody = parseBody(body);
    for (var key in parsedBody) {
      if (Object.prototype.hasOwnProperty.call(parsedBody, key) && (form[key] == null || form[key] === '')) {
        form[key] = parsedBody[key];
      }
    }
    // ext JSON 里偶尔才带 eid / wg / 定位，做一次兜底
    if (form.ext) {
      try {
        var ext = JSON.parse(form.ext);
        if (ext && typeof ext === 'object') {
          if (!form['x-api-eid-token'] && ext['x-api-eid-token']) form['x-api-eid-token'] = String(ext['x-api-eid-token']);
          if (!form['wg-sdk-token'] && ext['wg-sdk-token']) form['wg-sdk-token'] = String(ext['wg-sdk-token']);
          if (!form.area && ext.area) form.area = String(ext.area);
          if (!form.longitude && ext.longitude) form.longitude = String(ext.longitude);
          if (!form.latitude && ext.latitude) form.latitude = String(ext.latitude);
        }
      } catch (e) {
        /* ext 不是 JSON 就忽略 */
      }
    }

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

    // UA 自身能解析 clientVersion / build，作兜底
    if (!clientVersion) {
      var uaCv = /^jdapp;[^;]*;([^;]+);/i.exec(ua);
      if (uaCv) clientVersion = uaCv[1];
    }
    if (!build) {
      var uaBuild = /appBuild\/(\d+)/i.exec(ua);
      if (uaBuild) build = uaBuild[1];
    }
    // 品牌兜底
    if (!dBrand) dBrand = 'iPhone';

    // 定位：先取表单 / ext 的明文，再用 Referer 里的 tttparams 兜底
    var area = pick(form, ['area', 'gps_area', 'un_area', 'lbsArea']);
    if (!isArea(area)) area = '';
    var longitude = pick(form, ['longitude', 'lng']);
    var latitude = pick(form, ['latitude', 'lat']);
    if (!isCoordinate(longitude) || !isCoordinate(latitude)) {
      longitude = '';
      latitude = '';
    }
    if (!area || !longitude || !latitude) {
      var refLoc = locationFromReferer(headerOf('Referer'));
      if (!area && refLoc.area) area = refLoc.area;
      if (!longitude && refLoc.longitude) longitude = refLoc.longitude;
      if (!latitude && refLoc.latitude) latitude = refLoc.latitude;
    }

    // 明文 / 格式校验（iOS 号必须齐全，和仓库 REQUIRED_FIELDS 对齐）
    if (!pt_key || !pt_pin) return done();
    if (!eid || !/^jdd/i.test(eid) || eid.length < 100 || eid.length > 400) return done();

    var wgOk = !!wg && /^jdd01/i.test(wg) && wg.length > 100;
    if (!wgOk) wg = '';

    if (!/^[0-9A-Za-z_-]{16,64}$/.test(uuid) || /^R4iS/.test(uuid)) return done();
    if (openudid && !/^[0-9A-Za-z_-]{16,64}$/.test(openudid)) openudid = '';

    if (!dModel || !osVersion) return done();
    if (build && !/^\d+$/.test(build)) build = '';
    if (clientVersion && !/^[\d.]+$/.test(clientVersion)) clientVersion = '';
    if (screen && !/^\d{2,4}\*\d{2,4}$/.test(screen)) screen = '';
    if (partner && partner.length > 40) partner = '';

    var parts = [
      'pt_key=' + pt_key,
      'pt_pin=' + pt_pin,
      'user-agent=' + ua,
      'uuid=' + uuid,
      'openudid=' + (openudid || uuid),
      'x-api-eid-token=' + eid,
    ];
    if (wg) parts.push('wg-sdk-token=' + wg);
    parts.push('d_brand=' + dBrand);
    parts.push('d_model=' + dModel);
    parts.push('osVersion=' + osVersion);
    if (build) parts.push('build=' + build);
    if (clientVersion) parts.push('clientVersion=' + clientVersion);
    if (screen) parts.push('screen=' + screen);
    if (partner) parts.push('partner=' + partner);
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

    var subtitle =
      'pin=' +
      pt_pin +
      ' iOS build=' +
      (build || '-') +
      ' client=' +
      (clientVersion || '-') +
      ' wg=' +
      (wg ? '有' : '无') +
      ' 定位=' +
      (area && longitude && latitude ? '有' : '无');

    try {
      $notify(TITLE, subtitle, cfg);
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
