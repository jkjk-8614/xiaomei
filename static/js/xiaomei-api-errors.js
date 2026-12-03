(function (root) {
    'use strict';

    const generic = '请求失败';

    function printable(value) {
        if (typeof value === 'string') return value;
        if (value == null) return '';
        try { return JSON.stringify(value) || ''; } catch (_) { return ''; }
    }

    function issue(value) {
        if (!value || typeof value !== 'object') return printable(value);
        const text = printable(value.msg ?? value.message ?? value);
        const path = Array.isArray(value.loc) ? value.loc.filter(part => part !== 'body').join('.') : '';
        return path && text ? path + ': ' + text : text;
    }

    function describe(data, fallback = generic) {
        if (!data) return fallback;
        if (typeof data === 'string') return data || fallback;
        const detail = data.detail ?? data.error ?? data.message;
        if (typeof detail === 'string') return detail || fallback;
        if (Array.isArray(detail)) return detail.map(issue).filter(Boolean).join('\n') || fallback;
        if (detail && typeof detail === 'object') return printable(detail.message ?? detail.msg ?? detail) || fallback;
        return printable(data) || fallback;
    }

    async function read(response, fallback = generic) {
        let body;
        try { body = await response.text(); } catch (_) { return fallback; }
        if (!body) return fallback;
        let parsed;
        try { parsed = JSON.parse(body); } catch (_) { return body; }
        return describe(parsed, fallback);
    }

    const invalidRequest = '上游未接受当前请求。请检查输入和生成设置。';
    const invalidKey = '上游身份验证失败。请在「API 设置」检查 API Key。';
    const permissionDenied = '上游拒绝访问。请检查 API Key 和模型权限。';
    const sizeLimit = '提交内容超过上游大小限制。请缩小参考素材后再试。';
    const unsupportedFormat = '上游不支持当前文件格式。请检查参考素材或输出格式。';
    const rateLimited = '请求过于频繁，上游已限流。请稍后再试。';
    const timedOut = '等待请求结果超时。可先查看平台任务状态。';
    const unavailable = '上游服务暂时不可用。请稍后再试。';

    const chineseErrors = [
        [/\b(?:insufficient[_ ](?:quota|balance|user_quota|user_balance)|quota[_ ]exceeded|quota exhausted|resource[_ ]exhausted|billing[_ ]hard[_ ]limit|precharge)\b/i, '上游账户额度或余额不足。请检查生成平台的余额和配额。'],
        [/\b(?:unauthorized|unauthenticated|(?:invalid|missing|expired)[_ ]api[_ ]key|api[_ ]key[_ ](?:invalid|expired|not valid)|missing authorization)\b/i, invalidKey],
        [/\b(?:rate[_ ]limit(?:ed|[_ ]exceeded)?|too many requests|throttled)\b/i, rateLimited],
        [/\b(?:content[_ ]policy(?:[_ ]violation)?|content[_ ]blocked|safety system|content moderation|unsafe (?:prompt|image))\b/i, '上游内容审核拒绝了本次请求。'],
        [/\b(?:model[_ ]not[_ ]found|channel not found|model (?:is )?(?:unavailable|not supported)|not supported model)\b/i, '上游找不到可用的生成模型。请检查所选模型及平台权限。'],
        [/\b(?:unsupported|invalid)[_ ](?:image[_ ]format|file[_ ]format|media[_ ]type)\b/i, unsupportedFormat],
        [/\b(?:invalid|unsupported)[_ ](?:size|resolution|aspect[_ ]ratio)\b/i, '上游不支持当前尺寸或画幅。请检查生成设置。'],
        [/\b(?:payload too large|(?:image|file) (?:is )?too large|request entity too large)\b/i, sizeLimit],
        [/\binvalid image request\s*;\s*check request parameters\b/i, '生图请求无效，请检查参考图和生成设置。'],
        [/\b(?:invalid[_ ](?:request(?:[_ ]error)?|parameter)|bad request|validation error|unprocessable entity)\b/i, invalidRequest],
        [/\b(?:forbidden|permission[_ ]denied|access[_ ]denied)\b/i, permissionDenied],
        [/\b(?:timed out|timeout|deadline[_ ]exceeded)\b/i, timedOut],
        [/\b(?:failed to fetch|network(?:error| error)|connection (?:refused|reset|closed)|econn(?:reset|refused))\b/i, '连接失败。请检查网络和生成平台状态。'],
        [/\b(?:service[_ ](?:temporarily[_ ])?unavailable|server[_ ](?:error|busy)|internal[_ ](?:server[_ ])?error|bad gateway|overloaded)\b/i, unavailable],
        [/\b(?:no (?:output |generated )?images? (?:returned|generated|found)|empty (?:image|response))\b/i, '本次生成没有返回图片。'],
    ];

    const chineseHttpErrors = {
        400: invalidRequest,
        401: invalidKey,
        402: '上游要求付款。请检查生成平台的余额和配额。',
        403: permissionDenied,
        404: '上游找不到请求的资源。请检查接口地址或所选模型。',
        408: timedOut,
        413: sizeLimit,
        415: unsupportedFormat,
        422: invalidRequest,
        429: rateLimited,
        451: '上游拒绝了本次请求。可联系生成平台核查。',
        504: timedOut,
    };

    function chineseError(message, { fallback = true, translate } = {}) {
        if (!message) return message;
        const body = message.match(/^(?:[^{}\n]*[：:]\s*)?(\{\s*"[\s\S]*)$/)?.[1];
        const fields = {};
        // The API may truncate a response before its JSON closes.
        for (const [, field, value] of (body || '').matchAll(/"(message|msg|detail|error|code|status|status_code)"\s*:\s*("(?:[^"\\]|\\.)*"|\d+)/g)) {
            try { fields[field] ??= String(JSON.parse(value)); } catch (_) {}
        }

        const detail = fields.message || fields.msg || fields.detail || fields.error || (body ? '' : message);
        const codeSuffix = detail.match(/\s*[（(]\s*错误码[：:]\s*([\w.-]+)\s*[）)]\s*$/);
        const reasonWithPrefix = codeSuffix ? detail.slice(0, codeSuffix.index) : detail;
        const prefix = body ? '' : (reasonWithPrefix.match(/^[^：:\n。！？]*\p{Script=Han}[^：:\n。！？]*[：:]\s*(?=[a-z])/iu)?.[0] || '');
        const reason = reasonWithPrefix.slice(prefix.length);
        const code = fields.code || codeSuffix?.[1] || fields.status || '';
        const codeLabel = /^[\w.-]{1,80}$/.test(code) ? '（错误码：' + code + '）' : '';
        if (/\p{Script=Han}/u.test(reason)) return body ? reason + codeLabel : message;

        const status = fields.status_code?.match(/^[45]\d{2}$/)?.[0]
            || message.match(/\b(?:HTTP(?:\/\d(?:\.\d)?)?|status(?: code)?)\s*[:：]?\s*([45]\d{2})\b/i)?.[1]
            || reason.match(/^\s*([45]\d{2})(?:\b|$)/)?.[1];
        const matchedReason = chineseErrors.find(([pattern]) => pattern.test(reason));
        const completeMatch = reason.replace(/[.!?]+$/, '') === matchedReason?.[0].exec(reason)?.[0];
        const translation = !completeMatch && /[a-z]{2,}\s+[a-z]{2,}/i.test(reason) ? translate?.(reason) : '';
        const explanation = translation || matchedReason?.[1]
            || chineseErrors.find(([pattern]) => pattern.test(code))?.[1]
            || chineseHttpErrors[status]
            || (status?.startsWith('5') ? unavailable : '');
        if (!explanation && !fallback) return message;
        return prefix + (explanation || '运行失败，暂时无法识别具体原因。')
            + (codeLabel || (status ? '（HTTP ' + status + '）' : ''));
    }

    root.XiaomeiApiErrors = { read, describe, chineseError };
})(window);
