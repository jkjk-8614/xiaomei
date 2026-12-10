"""Local product protection shared by image providers; no paid calls in this module."""
import copy
import hashlib
import importlib.util
import json
import math
import re
import threading
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageOps
from physical_dimensions import (migrate_dimensions, buildNormalizedDimensions, dimension_signature,
                                 GeometryGuideGenerator, compile_dimension_prompt)


GOOGLE_SOURCE = 'https://ai.google.dev/gemini-api/docs/image-generation'
OPENAI_SOURCE = 'https://developers.openai.com/api/reference/python/resources/images/methods/edit'
VOLCENGINE_SOURCE = 'https://www.volcengine.com/docs/82379/1541523'
RATIOS = ['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9']
_CACHE_LOCK = threading.Lock()
PRODUCT_CATEGORIES = dict(textile='地毯／布艺／家纺', clothing='服装／鞋帽', bag='箱包／皮具',
                          furniture='家具／家居摆件', frame='相框／装饰画', box='包装盒',
                          cylinder='瓶罐／杯具', beauty='美妆／个护', jewelry='珠宝／饰品',
                          electronics='电子设备', appliance='家用电器', food='食品／饮料', toy='玩具／文具')
PRODUCT_GEOMETRIES = dict(plane='矩形／方形平面', circle='圆形平面', oval='椭圆形平面',
                         polygon='多边形平面', box='长方体／盒状', cylinder='圆柱形', cone='圆锥／收口形',
                         sphere='球形', curved='弧面／曲面', soft='软质／可折叠', other='不规则')


def capabilities(provider, model, protocol, request_mode, transport_limit=16):
    """Recognize image editing model families and preserve the catalog ID."""
    name = str(model).lower().removeprefix('models/')
    gemini_name = name.removesuffix('-preview')
    banana_version = r'nano-banana-\d+(?:\.\d+)*'
    google = bool(re.fullmatch(
        rf'gemini-(?:\d+(?:\.\d+)*-(?:pro|flash(?:-lite)?)-image|{banana_version})', gemini_name,
    ))
    alias = name in {'nano-banana', 'nano-banana-pro'} or bool(re.fullmatch(banana_version, gemini_name))
    gpt_fixed_1k = name in {'gpt-image-2-1k', 'gpt-image-2-all', 'gpt-image-2.5-1k'}
    gpt = gpt_fixed_1k or bool(re.fullmatch(
        r'gpt-image-2(?:\.\d+-(?:flare|sunburst))?(?:-\d{4}-\d{2}-\d{2}|-high|-medium)?', name,
    ))
    seedream = (
        bool(re.match(r'(?:doubao-)?seedream-(?:[4-9](?:[.-]\d+)?(?:-[a-z0-9]+)*)$', name))
        and not re.search(r'(?:^|-)t2i(?:-|$)', name)
    )
    base_url = str(provider.get('base_url', ''))
    direct_google = 'generativelanguage.googleapis.com' in base_url
    direct_openai = 'api.openai.com' in base_url
    direct_volcengine = 'volces.com' in base_url
    transport = ('google-generate-content' if protocol == 'gemini' else
                 'codex' if protocol == 'codex' else
                 'volcengine-images' if protocol == 'volcengine' else
                 'apimart-images' if protocol == 'apimart' else
                 'openai-images' if protocol == 'openai' and request_mode == 'openai' else request_mode)
    known_route = transport in {
        'google-generate-content', 'openai-images', 'codex',
        'volcengine-images', 'apimart-images', 'openai-json', 'openai-responses',
    }
    supported = known_route and (gpt or google or alias or seedream)
    legacy = gemini_name == 'gemini-2.5-flash-image' or name == 'nano-banana'
    ratios = RATIOS + ['1:4', '4:1', '1:8', '8:1'] if gemini_name in {
        'gemini-3.1-flash-image', 'gemini-nano-banana-2.1', 'gemini-nano-banana-3',
        'nano-banana-2', 'nano-banana-2.1', 'nano-banana-3',
    } else RATIOS
    lite = 'lite' in name
    pro = 'pro' in name
    seedream_compact = seedream and bool(re.search(r'(?:^|-)5[.-]0-(?:pro|flash)(?:-|$)', name))
    limit = 16 if gpt else (14 if google and not legacy else (10 if seedream_compact else 14 if seedream else None))
    # Alias/version and proxy limits are not official limits. Stay within a
    # conservative application budget until the channel is independently probed.
    budget = min(transport_limit, limit or (3 if legacy or alias else 1))
    gpt_next = gpt and name.startswith(('gpt-image-2.5-', 'gpt-image-2.6-'))
    output_sizes = (['1K'] if legacy or lite else ['1K', '2K', '4K']) if google or alias else (
        ['1K'] if gpt_fixed_1k else ['auto', 'pixel-dimensions']
    )
    return dict(provider='openai' if gpt else 'google' if google or alias else 'bytedance' if seedream else 'unknown',
                modelId=model, channelId=provider.get('id'), transport=transport,
                supported=supported, supportsImageReferences=supported,
                supportsMultipleReferences=supported and budget > 1,
                maxReferenceImages=limit if (direct_google or direct_openai or direct_volcengine) else None,
                applicationReferenceLimit=budget,
                preferredReferenceImages=1 if lite else 3 if legacy or alias else 5 if (pro and not seedream) else 4,
                supportsImageEditing=supported,
                maskEditMode='native-raster-mask' if gpt and transport == 'openai-images' else 'semantic-only' if (google or alias or seedream) else 'none',
                maskAppliesToFirstImage=bool(gpt and transport == 'openai-images'),
                nativeMaskUsed=False, supportsTransparentOutput=bool(gpt_next),
                supportedAspectRatios=ratios if google or alias else [],
                supportedOutputSizes=output_sizes,
                availableQualities=(['auto', 'low', 'medium', 'high', 'xhigh', 'max'] if gpt_next else ['auto', 'low', 'medium', 'high']) if gpt else [],
                supportsNativeControlNet=False, supportsNativeDepthControl=False,
                supportsNativeEdgeControl=False, supportsNativeCameraControl=False,
                supportsPhysicalDimensionParameters=False,
                supportsGeometryGuide=supported, supportsLocalProductProtection=supported,
                verificationSource=OPENAI_SOURCE if gpt else VOLCENGINE_SOURCE if seedream else GOOGLE_SOURCE,
                channelVerified=False, aliasVersionVerified=not alias,
                verifiedAt='2026-10-13', localPixelProtection=True,
                localFeatureAlignment=importlib.util.find_spec('cv2') is not None)


def normalize(raw):
    raw = copy.deepcopy(raw or {})
    if not raw.get('enabled'):
        return {'version': 1, 'enabled': False}
    if raw.get('version', 1) != 1:
        raise ValueError('产品保真配置版本暂不支持，请更新小美画布')
    raw.update(version=1, enabled=True)
    for key in ('categoryCustom', 'geometryCustom'):
        value = raw.get(key, '')
        if not isinstance(value, str) or len(value) > 120:
            raise ValueError('自定义产品类型和形状应为 120 字以内的文字')
        raw[key] = value.strip()
    raw.setdefault('mode', 'strict')
    if raw['mode'] not in {'strict', 'structure', 'view'}:
        raise ValueError('产品保真模式无效')
    raw.setdefault('fitOutputCanvas', False)
    if not isinstance(raw['fitOutputCanvas'], bool):
        raise ValueError('适配出图画幅必须为开关值')
    for field in ('identification', 'detail', 'view', 'generation', 'validation', 'retries', 'structure', 'dimensions', 'advanced'):
        if not isinstance(raw.get(field, {}), dict):
            raise ValueError('产品保真配置格式无效：' + field)
        raw.setdefault(field, {})
    raw['dimensions'] = migrate_dimensions(raw['dimensions'], raw.get('geometry', 'plane'))
    if raw['identification'].get('enabled', True) is False:
        raw.update(category='auto', geometry='auto')
        raw['dimensions']['enabled'] = False
    if raw['structure'].get('enabled', True) is False:
        for key in ('lockRatio', 'lockOutline', 'lockLines', 'lockSymmetry', 'lockLayout'):
            raw['structure'][key] = False
        if raw['mode'] == 'strict':
            raw['mode'] = 'structure'
            raw['generation']['allowedEdits'] = 'lighting'
    if raw['view'].get('enabled', True) is False:
        raw['view'].update(mode='keep', yaw=0, pitch=0, roll=0, framing='medium', fov=50, proxyEnabled=False)
        if raw['mode'] == 'view':
            raw['mode'] = 'structure'
            raw['generation']['allowedEdits'] = 'lighting'
    view = raw['view']
    view.setdefault('mode', 'keep')
    view.setdefault('yaw', 0)
    view.setdefault('pitch', 0)
    view.setdefault('roll', 0)
    view.setdefault('framing', 'medium')
    view.setdefault('fov', 50)
    if view['mode'] not in {'keep', 'minor', 'target'}:
        raise ValueError('产品视角模式无效')
    if view['framing'] not in {'closeup', 'close', 'medium', 'full', 'wide'}:
        raise ValueError('产品景别无效')
    try:
        view['fov'] = float(view['fov'])
        angles = {key: float(view[key]) for key in ('yaw', 'pitch', 'roll')}
    except (TypeError, ValueError) as exc:
        raise ValueError('产品视角角度和镜头参数需要填写数字') from exc
    if not math.isfinite(view['fov']) or not 18 <= view['fov'] <= 120:
        raise ValueError('镜头视野角应在 18° 到 120° 之间')
    if any(not math.isfinite(value) for value in angles.values()):
        raise ValueError('产品视角角度需要填写有限数字')
    if not -180 <= angles['yaw'] <= 180 or any(not -90 <= angles[key] <= 90 for key in ('pitch', 'roll')):
        raise ValueError('水平环绕应在 -180° 到 180°，俯仰与旋转应在 -90° 到 90°')
    if raw['generation'].get('enabled', True) is False:
        raw['generation']['allowedEdits'] = 'background' if raw['mode']=='strict' else 'view' if raw['mode']=='view' else 'lighting'
    if raw['advanced'].get('enabled', True) is False:
        raw['detail'].update(highPassRadiusPx=2, highPassGain=2)
        raw.update(maskFeatherPx=0, alignmentThreshold=.85)
    buildNormalizedDimensions(raw['dimensions'])
    if raw['dimensions']['enabled']:
        dims = raw['dimensions']
        raw['geometry'] = {'rectangle': 'plane', 'cuboid': 'box', 'circle': 'circle'}[dims['shape']]
        if raw['structure'].get('enabled', True):
            raw['structure']['lockRatio'] = dims['aspectRatioLock']
            raw['structure']['lockOutline'] = dims['outlineLock']
        if dims['constraintMode'] == 'protect':
            raw['mode'] = 'strict'
            raw['generation']['allowedEdits'] = 'background'
        elif raw['mode'] == 'strict':
            raw['mode'] = 'structure'
            raw['generation']['allowedEdits'] = 'lighting'
    detail = raw['detail']
    detail.setdefault('enabled', True)
    detail.setdefault('inputMode', 'combined')
    detail.setdefault('highPassRadiusPx', 2)
    detail.setdefault('highPassGain', 2)
    detail.setdefault('autoCrops', False)
    detail.setdefault('cropCount', 2)
    detail.setdefault('restoreMode', 'off')
    detail.setdefault('restoreStrength', .3)
    if not detail['enabled']:
        detail.update(inputMode='original', restoreMode='off')
    if raw['validation'].get('enabled', True) is False:
        raw['validation']['ratioTolerancePct'] = 5
    if not 0 <= float(raw.get('maskFeatherPx', 0)) <= 8 or not .7 <= float(raw.get('alignmentThreshold', .85)) <= 1:
        raise ValueError('蒙版羽化应为 0–8px，对齐门槛应为 0.7–1')
    if detail['inputMode'] not in {'original', 'highpass', 'crops', 'combined'}:
        raise ValueError('细节输入方式无效')
    if not .5 <= float(detail['highPassRadiusPx']) <= 8 or not 0 <= int(detail['cropCount']) <= 3:
        raise ValueError('高反差半径应为 0.5–8px，裁切数量应为 0–3')
    if not .5 <= float(detail['highPassGain']) <= 4 or not isinstance(detail['autoCrops'], bool):
        raise ValueError('高反差增益应为 0.5–4，自动裁切必须为开关值')
    if detail['restoreMode'] not in {'off', 'auto'} or not 0 <= float(detail['restoreStrength']) <= 1:
        raise ValueError('细节恢复仅支持关闭或可靠对齐后自动恢复，强度应为 0–1')
    view_changed = view['mode'] != 'keep' or any(angles.values()) or view['framing'] != 'medium' or view['fov'] != 50
    if raw['mode'] == 'strict' and view_changed:
        raise ValueError('严格保真需要保持原视角；请保留原角度或切换视角保真并补充多视角参考')
    if raw['mode'] == 'strict' and raw['generation'].get('allowedEdits', 'background') != 'background':
        raise ValueError('严格保真只改变背景；修改产品光照或材质请使用结构保真')
    if raw['retries'].get('enabled'):
        raise ValueError('自动重试暂不可用：渠道费用未知，请查看结果后手动重试')
    scope = raw['generation'].get('allowedEdits', 'view' if raw['mode']=='view' else 'lighting' if raw['mode']=='structure' else 'background')
    if scope not in {'background', 'lighting', 'material', 'view'}:
        raise ValueError('允许变化范围无效')
    if raw['mode'] != 'view' and (scope == 'view' or view_changed):
        raise ValueError('指定拍摄角度请切换为「换拍摄角度」；光影融合由 AI 自由决定机位')
    tolerance = float(raw['validation'].get('ratioTolerancePct', 5))
    if not 1 <= tolerance <= 20:
        raise ValueError('实验比例误差阈值应为 1–20%')
    return raw


def load_image(url, resolve):
    path = resolve(str(url or ''))
    if not path or not Path(path).is_file():
        raise ValueError('产品保真需要已保存的本地图片，请先将参考图导入画布')
    with Image.open(path) as image:
        if image.width * image.height > 32_000_000:
            raise ValueError('产品保真原图超过 3200 万像素，请先缩小副本')
        image.load()
        return ImageOps.exif_transpose(image).convert('RGBA')


def product_mask(source, config, resolve):
    if config.get('maskUrl'):
        uploaded = load_image(config['maskUrl'], resolve)
        if uploaded.size != source.size:
            raise ValueError('产品蒙版与原图尺寸不一致；请使用白色保护产品、黑色表示背景的同尺寸蒙版')
        mask = uploaded.convert('L')
    elif config.get('maskStrokes'):
        mask = Image.new('L', source.size, 0)
        draw = ImageDraw.Draw(mask)
        strokes = config['maskStrokes']
        if len(strokes) > 500:
            raise ValueError('蒙版笔画过多，请上传蒙版图片')
        for stroke in strokes:
            if 'rect' in stroke:
                rect = stroke['rect']
                if not isinstance(rect, (list, tuple)) or len(rect) != 4:
                    raise ValueError('商品保护框无效，请重新框选')
                x, y, w, h = (float(value) for value in rect)
                if not all(math.isfinite(value) for value in (x, y, w, h)) or min(x, y) < 0 or min(w, h) <= 0 or x+w > 1.00001 or y+h > 1.00001:
                    raise ValueError('商品保护框超出原图，请重新框选')
                box = (round(x*source.width), round(y*source.height), round((x+w)*source.width), round((y+h)*source.height))
                draw.rectangle(box, fill=0 if stroke.get('erase') else 255)
                continue
            points = stroke.get('points', [])
            if len(points) > 2000:
                raise ValueError('单条蒙版笔画过长')
            coords = [(round(float(p[0]) * source.width), round(float(p[1]) * source.height)) for p in points]
            width = max(1, round(float(stroke.get('width', .03)) * min(source.size)))
            if not 1 <= width <= min(source.size):
                raise ValueError('蒙版画笔宽度无效')
            fill = 0 if stroke.get('erase') else 255
            if coords:
                draw.line(coords, fill=fill, width=width)
                for x, y in coords:
                    draw.ellipse((x-width/2, y-width/2, x+width/2, y+width/2), fill=fill)
    else:
        mask = source.getchannel('A')
        if mask.getextrema() == (255, 255):
            return None
    # An uploaded mask cannot make fully transparent source pixels opaque.
    mask = Image.fromarray(np.minimum(np.asarray(mask), np.asarray(source.getchannel('A'))).astype('uint8'))
    if not mask.getbbox():
        raise ValueError('产品蒙版为空，请画出需要保护的产品区域')
    return mask


def highpass(source, radius, gain=2):
    rgb = np.asarray(source.convert('RGB'), dtype=np.float32) / 255
    linear = np.where(rgb <= .04045, rgb / 12.92, ((rgb + .055) / 1.055) ** 2.4)
    # Pillow GaussianBlur requires integer channels; quantization is below
    # preview resolution. Float subtraction preserves negative frequencies.
    blur = np.asarray(Image.fromarray(np.round(linear * 255).astype('uint8')).filter(ImageFilter.GaussianBlur(radius)), dtype=np.float32) / 255
    quantized = np.round(linear * 255) / 255
    response = np.clip(.5 + float(gain) * (quantized - blur), 0, 1)
    response[np.asarray(source.getchannel('A')) == 0] = .5
    return Image.fromarray(np.round(response * 255).astype('uint8'), 'RGB')


def crop_box(roi, size):
    x, y, w, h = (float(roi.get(k, 0)) for k in ('x', 'y', 'w', 'h'))
    if not all(math.isfinite(v) for v in (x, y, w, h)) or min(x, y) < 0 or min(w, h) <= 0 or x+w > 1.00001 or y+h > 1.00001:
        raise ValueError('局部细节框超出原图，请重新框选')
    box = (round(x*size[0]), round(y*size[1]), round((x+w)*size[0]), round((y+h)*size[1]))
    if box[2] <= box[0] or box[3] <= box[1]:
        raise ValueError('局部细节框太小，请重新框选')
    return box


def detect_detail_rois(source, mask, count=2, exclusions=()):
    """Rank bounded texture windows; no semantic LOGO/OCR inference or upscaling."""
    if count <= 0:
        return []
    work = source.copy()
    work.thumbnail((768, 768), Image.Resampling.LANCZOS)
    width, height = work.size
    if min(width, height) < 24:
        return []
    region = (mask if mask is not None else source.getchannel('A')).resize(work.size, Image.Resampling.NEAREST)
    bbox = region.getbbox()
    if not bbox:
        return []
    # Exclude the alpha/mask seam from scoring, which otherwise dominates.
    gate = np.asarray(region.filter(ImageFilter.MinFilter(7))) >= 240
    gray = work.convert('L')
    energy = np.abs(np.asarray(gray, dtype=np.float32) - np.asarray(gray.filter(ImageFilter.GaussianBlur(2)), dtype=np.float32)) * gate
    if not gate.any() or float(energy.max()) < 2:
        return []
    integral = np.pad(energy.cumsum(0).cumsum(1), ((1, 0), (1, 0)))
    coverage = np.pad(gate.astype(np.int32).cumsum(0).cumsum(1), ((1, 0), (1, 0)))
    def total(array, x, y, w, h):
        return array[y+h, x+w] - array[y, x+w] - array[y+h, x] + array[y, x]
    def overlap(a, b):
        area = max(0, min(a['x']+a['w'], b['x']+b['w'])-max(a['x'], b['x'])) * max(0, min(a['y']+a['h'], b['y']+b['h'])-max(a['y'], b['y']))
        return area / max(1e-12, min(a['w']*a['h'], b['w']*b['h']))
    candidates = []
    for fraction in (.22, .34):
        w = min(width, max(24, round((bbox[2]-bbox[0])*fraction)))
        h = min(height, max(24, round((bbox[3]-bbox[1])*fraction)))
        xs = sorted(set(range(max(0, bbox[0]), min(width-w, bbox[2])+1, max(8, w//3))) | {max(0, min(width-w, bbox[2]-w))})
        ys = sorted(set(range(max(0, bbox[1]), min(height-h, bbox[3])+1, max(8, h//3))) | {max(0, min(height-h, bbox[3]-h))})
        for y in ys:
            for x in xs:
                pixels = int(total(coverage, x, y, w, h))
                if pixels < w*h*.6:
                    continue
                score = float(total(integral, x, y, w, h))/(w*h)
                if score < 1:
                    continue
                candidates.append((score, dict(x=x/width, y=y/height, w=w/width, h=h/height, source='auto')))
    selected = []
    for score, roi in sorted(candidates, key=lambda item: -item[0]):
        if any(overlap(roi, other) > .25 for other in [*exclusions, *selected]):
            continue
        selected.append(roi)
        if len(selected) >= min(3, count):
            break
    return selected


def perspective_proxy(ratio, view):
    """A simple planar target, not an inferred 3D reconstruction."""
    yaw, pitch, roll = [math.radians(float(view.get(k,0))) for k in ('yaw','pitch','roll')]
    if max(abs(math.degrees(yaw)),abs(math.degrees(pitch))) > 60:
        raise ValueError('平面透视代理只支持左右／俯仰 ±60°，更大角度请提供真实视角图')
    points = np.array([[-ratio/2,-.5,0],[ratio/2,-.5,0],[ratio/2,.5,0],[-ratio/2,.5,0]],dtype=float)
    y = np.array([[math.cos(yaw),0,math.sin(yaw)],[0,1,0],[-math.sin(yaw),0,math.cos(yaw)]])
    p = np.array([[1,0,0],[0,math.cos(pitch),-math.sin(pitch)],[0,math.sin(pitch),math.cos(pitch)]])
    r = np.array([[math.cos(roll),-math.sin(roll),0],[math.sin(roll),math.cos(roll),0],[0,0,1]])
    rotated = points@(r@p@y).T
    distance = max(3,ratio*2)
    xy = rotated[:,:2]*distance/(distance+rotated[:,2:3])
    xy = (xy-(xy.max(axis=0)+xy.min(axis=0))/2)*700/max(np.ptp(xy,axis=0))+512
    image = Image.new('RGB',(1024,1024),'white')
    draw = ImageDraw.Draw(image)
    polygon = [tuple(pt) for pt in xy]
    draw.polygon(polygon,fill='#d9dde1')
    draw.line(polygon+[polygon[0]],fill='#28343f',width=12)
    for i,(x,z) in enumerate(polygon):
        draw.ellipse((x-10,z-10,x+10,z+10),fill='#238d82')
        draw.text((x+12,z),str(i+1),fill='black')
    return image


def preprocess(refs, config, caps, resolve, save):
    config = normalize(config)
    if not config['enabled']:
        return None
    if not caps['supported']:
        raise ValueError('当前模型或渠道尚未验证产品保真参考图链路，请选择已接入的 GPT-Image、Gemini 或 Seedream 图片模型')
    dimensions = config['dimensions']
    physical = dimensions['enabled']
    ids = [r.get('reference_id', '') for r in refs]
    if not all(ids) or len(set(ids)) != len(ids):
        raise ValueError('参考图身份缺失或重复，请在产品保真节点重新选择主图并更新处理结果')
    if any(not (path := resolve(str(r.get('url') or ''))) or not Path(path).is_file() for r in refs):
        raise ValueError('产品保真参考图必须先保存到本地；请导入远程图片，避免渠道遗漏参考图')
    selected = config.get('productReferenceId')
    if selected not in ids and refs:
        raise ValueError('产品主参考图已移除或替换，请重新选择')
    if not refs and (not physical or dimensions['constraintMode']=='protect'):
        raise ValueError('产品保护需要原产品图；Prompt／Guide 可在填写真实尺寸后使用软约束')
    source = load_image(refs[ids.index(selected)]['url'], resolve) if refs else None
    mask = product_mask(source, config, resolve) if source is not None else None
    if config['mode'] == 'strict' and mask is None:
        raise ValueError('严格保真需要透明产品 PNG、已有黑白蒙版或手动画蒙版；不能仅靠提示词保护产品')
    budget = caps['applicationReferenceLimit']
    if len(refs) > budget and not physical:
        raise ValueError(f'当前渠道产品保真最多提交 {budget} 张参考图；用户原图不会被丢弃，请减少参考图')
    warnings = []
    omitted = []
    refs = [{**ref, 'role': 'product_reference' if ref['reference_id']==selected else 'user_reference'} for ref in refs]
    if len(refs) > budget:
        keep = [r for r in refs if r['reference_id']==selected]
        keep += [r for r in refs if r['reference_id']!=selected][:max(0,budget-len(keep))]
        retained = {r['reference_id'] for r in keep}
        omitted += [dict(reference_id=r['reference_id'], role=r['role'], name=r.get('name','用户参考图'), reason='参考图数量限制') for r in refs if r['reference_id'] not in retained]
        refs = [r for r in refs if r['reference_id'] in retained]
    if not refs:
        warnings.append('没有原产品参考图：只能约束抽象比例，不能保证产品身份、外轮廓、细节或真实厘米尺度')
    if not caps['channelVerified']:
        warnings.append('渠道能力未全部验证；参考图数量使用保守的应用限制，费用未知')
    if not caps['aliasVersionVerified']:
        warnings.append('该渠道使用 Nano Banana 别名；实际上游版本未确认，不将别名改写为官方型号')
    if caps['provider'] == 'google':
        warnings.append('Google 使用语义编辑；产品蒙版仅在本地合成使用，未上传为原生二值 mask')
        if 'lite' in str(caps['modelId']).lower():
            warnings.append('Lite 只生成 1K 背景；未针对多参考图优化，优先少量原始产品图')
    elif caps['provider'] == 'bytedance':
        warnings.append('Seedream 使用语义编辑；产品蒙版仅在本地合成使用，未上传为原生二值 mask')
    if config['mode'] == 'strict' and ids.index(selected) != 0:
        warnings.append('产品主图不是第一张：保持用户顺序，使用本地蒙版合成，不提交原生 mask')
    assets = []
    content_hash = hashlib.sha256(source.tobytes() + str(source.size).encode()).hexdigest() if source is not None else dimension_signature(dimensions)
    def asset(image, role, label, parameter):
        key = hashlib.sha256((content_hash + role + json.dumps(parameter, sort_keys=True)).encode()).hexdigest()
        url = save(image, 'fidelity_' + key + '.png', cached=True)
        item = dict(url=url, name=label, kind='image', role=role, reference_id=key,
                    parentReferenceId=selected, source='derived', width=image.width, height=image.height)
        assets.append(item)
        return item
    mask_asset = asset(mask, 'product-mask', '主体蒙版（白色保护）', config.get('maskStrokes', []) + [config.get('maskUrl', ''), hashlib.sha256(mask.tobytes()).hexdigest()]) if mask else None
    derived = []
    geometry_asset = None
    if physical and dimensions['constraintMode']=='guide':
        key = dimension_signature(dimensions)
        url = save(GeometryGuideGenerator.image(dimensions), 'geometry_'+key+'.png', cached=True)
        geometry_asset = dict(url=url,name='尺寸驱动结构代理：正面、侧面、简化轴测；只参考几何，不参考外观',
                              kind='image',role='geometry_reference',reference_id='geometry_'+key,
                              source='derived',parentReferenceId=selected,width=960,height=360)
        dimensions['guideAssetId'] = geometry_asset['reference_id']
        assets.append(geometry_asset)
        derived.append(geometry_asset)
        if dimensions['depth'] is None:
            warnings.append('厚度未知：结构代理仅提供正面轮廓，侧面和体积不能确定')
    else:
        dimensions['guideAssetId'] = None
    detail = config['detail']
    detected_rois = []
    if source is not None and detail['enabled'] and detail['inputMode'] in {'highpass', 'combined'}:
        work = source.copy()
        work.thumbnail((1536, 1536), Image.Resampling.LANCZOS)
        derived.append(asset(highpass(work, float(detail['highPassRadiusPx']), float(detail['highPassGain'])), 'highpass', '高反差：灰图仅参考纹理边缘，非真实颜色', dict(radius=detail['highPassRadiusPx'], gain=detail['highPassGain'])))
    if source is not None and detail['enabled'] and detail['inputMode'] in {'crops', 'combined'}:
        manual_rois = config.get('rois', [])[:int(detail['cropCount'])]
        # Validate manual regions before using them as automatic exclusions.
        for roi in manual_rois:
            crop_box(roi, source.size)
        if detail['autoCrops']:
            detected_rois = detect_detail_rois(source, mask, int(detail['cropCount'])-len(manual_rois), manual_rois)
            if detected_rois:
                warnings.append('自动裁切按本地纹理与边缘选区，不代表已识别 LOGO 或文字；请预览并人工确认')
                if mask is None:
                    warnings.append('缺少产品蒙版：自动选区可能包含背景，请画蒙版或改用手动 ROI')
            elif len(manual_rois) < int(detail['cropCount']):
                warnings.append('未找到可靠的高频细节候选区域；未添加自动裁切，请手动框选')
        for index, roi in enumerate([*manual_rois, *detected_rois]):
            box = crop_box(roi, source.size)
            derived.append(asset(source.crop(box), 'detail-crop', f'{"自动" if roi.get("source")=="auto" else "手动"}局部细节 {index+1}，原图归一化区域 {roi}', roi))
        if not manual_rois and not detail['autoCrops']:
            warnings.append('未框选局部区域：本次没有局部裁切参考，不进行自动猜测')
    if config['mode'] == 'view' and source is not None:
        warnings.append('目标角度由提示词表达；不可见面为 AI 推测，关闭旧视角高频回填和精确比例判定')
        if config['view'].get('proxyEnabled'):
            if config.get('geometry') != 'plane':
                warnings.append('当前几何不适用平面透视代理，已跳过；请提供真实多视角图')
            elif max(abs(float(config['view']['yaw'])), abs(float(config['view']['pitch']))) > 60:
                warnings.append('当前机位超过平面透视示意的 ±60° 范围，已跳过；侧面或背面请提供真实视角图')
            else:
                dimensions = config['dimensions']
                width,height = float(dimensions.get('width') or 0),float(dimensions.get('height') or 0)
                box = mask.getbbox() if mask else None
                ratio = width/height if width and height else (box[2]-box[0])/(box[3]-box[1]) if box else source.width/source.height
                if not width or not height:
                    warnings.append('透视代理使用参考图可见比例，不能代表真实三维尺寸')
                derived.insert(1 if geometry_asset else 0, asset(perspective_proxy(ratio, config['view']), 'perspective-proxy', '平面目标透视示意：仅参考形状和方向，非产品真实颜色或隐藏面', dict(ratio=ratio,view=config['view'])))
    available = max(0, budget-len(refs))
    if len(derived) > available:
        warnings.append(f'参考图预算不足，仅附加 {available} 张辅助图；保留所有用户参考图')
        omitted += [dict(reference_id=r['reference_id'],role=r['role'],name=r['name'],reason='参考图数量限制') for r in derived[available:]]
        derived = derived[:available]
    warnings += [f'已省略 {r["name"]}（{r["role"]}）：{r["reason"]}' for r in omitted]
    if geometry_asset and geometry_asset not in derived:
        warnings.append('本次结构图未进入模型请求：Guide 已退化为 Prompt 软约束，请减少其他参考图')
    ordered = [{**r, 'fidelity_reference': True} for r in refs] + [{**r, 'fidelity_reference': True} for r in derived]
    if len(ordered) > caps['preferredReferenceImages']:
        warnings.append(f'本次 {len(ordered)} 张图超过该型号建议数量 {caps["preferredReferenceImages"]}，不保证更多辅助图更有效')
    box = mask.getbbox() if mask else None
    dimensions = config['dimensions']
    physical_ratio = float(dimensions.get('width') or 0)/float(dimensions.get('height') or 1) if dimensions.get('width') and dimensions.get('height') else None
    return dict(config=config, source=source, mask=mask, reference_images=ordered,
                generatedAssets=assets, usedReferenceIds=[r['reference_id'] for r in ordered],
                detectedRois=detected_rois,
                modelCapabilities=caps, warnings=warnings, omittedReferences=omitted,
                normalizedDimensions=buildNormalizedDimensions(dimensions), dimensions=dimensions,
                geometryGuideUsed=bool(geometry_asset and geometry_asset in derived),
                sourceRatio=physical_ratio or ((box[2]-box[0])/(box[3]-box[1]) if box else None),
                sourceCanvasRatio=source.width/source.height if source is not None else None,
                productMask=mask_asset, bbox=list(mask.getbbox()) if mask else None,
                retryCount=0, costEstimate=None, appliedStrategy='local-pixel-composite' if config['mode']=='strict' else 'ordered-detail-references')


def prompt_for(prompt, context):
    config = context['config']
    view = config['view']
    view_specified = config['mode'] == 'view' and (view['mode'] != 'keep' or
        any(float(view[key]) for key in ('yaw', 'pitch', 'roll')) or view['framing'] != 'medium' or view['fov'] != 50)
    lines = [prompt, '产品保真参考说明：']
    category = config.get('categoryCustom') if config.get('category') == 'other' else PRODUCT_CATEGORIES.get(config.get('category'))
    geometry = config.get('geometryCustom') if config.get('geometry') == 'custom' else PRODUCT_GEOMETRIES.get(config.get('geometry'))
    if category:
        lines.append('用户确认的产品类型：' + category)
    if geometry:
        lines.append('用户确认的产品形状：' + geometry)
    for i, ref in enumerate(context['reference_images'], 1):
        if ref['reference_id'] == config.get('productReferenceId'):
            role = '产品真实外观、比例、颜色和标识基准'
        elif ref.get('source') == 'derived':
            role = ref['name']
        else:
            role = '用户参考图，沿用其原有用途'
        lines.append(f'图片 {i}：{role}。')
    scopes = dict(background='仅改变背景，保持产品位置、尺寸、原视角和内部像素；在产品周围生成环境和接触阴影', lighting='允许改变背景和环境光', material='仅允许指定局部材质变化', view='允许受控视角变化')
    fit_output = config.get('fitOutputCanvas', False) and not config['dimensions']['enabled']
    if config['mode'] == 'strict' and fit_output:
        scopes['background'] = '仅改变背景，保持产品原视角、长宽比例、外轮廓与花纹；原图将等比缩放至所选画幅内并居中，不裁切或拉伸产品'
    scope = config['generation'].get('allowedEdits', 'view' if config['mode']=='view' else 'lighting' if config['mode']=='structure' else 'background')
    if scope not in scopes:
        raise ValueError('允许变化范围无效')
    if scope == 'view' and not view_specified:
        scope = 'lighting'
    if config['generation'].get('enabled', True) or config['mode']=='strict':
        lines.append(scopes[scope])
        if config['mode'] != 'strict' and scope in {'lighting', 'view'}:
            lines.append('根据场景统一商品受光方向、明暗、色温与接触阴影，让商品与背景光影自然融合；保持商品固有颜色和材质特征。')
    if config['mode'] != 'strict' and not view_specified and scope == 'lighting':
        lines.append('未指定拍摄角度时，根据绘画要求与场景自由决定机位、产品朝向、透视和构图，并自然融合光影；不锁定原图机位。保持同一商品的真实结构、固有颜色、材质、标识和部件关系。')
    lines.append('保持真实产品身份，不增删 LOGO、文字、接口或部件。')
    if config['mode'] == 'strict':
        position = '将原图等比放入目标画幅并居中后的产品位置' if fit_output else '产品原位置'
        lines.append(f'本次只输出环境背景与接触阴影：原产品将由本地蒙版回贴。{position}留出空位，不绘制另一个产品、边框或文字；参考图用于环境布局和接触阴影位置。')
    if config.get('dimensionNotes'):
        lines.append('用户提供的真实尺寸说明：' + str(config['dimensionNotes'])[:200])
    if config['identification'].get('enabled', True):
        lines.extend(compile_dimension_prompt(config['dimensions']))
    for flag, instruction in dict(lockRatio='保持产品实体长宽比例', lockOutline='保持产品外轮廓', lockLines='保持真实直线、四角和矩形边界', lockSymmetry='保持已有对称结构', lockLayout='保持部件相对布局').items():
        if config['structure'].get(flag):
            lines.append(instruction + '（普通参考约束，不是模型原生控制参数）。')
    if view_specified:
        view = config['view']
        yaw, pitch, roll = (float(view[key]) for key in ('yaw', 'pitch', 'roll'))
        framing = dict(closeup='特写', close='近景', medium='中景', full='全景', wide='远景')[view['framing']]
        if abs(yaw) == 180:
            orbit = '相机绕到原图机位的反向 180°'
        elif abs(yaw) < 1:
            orbit = '相机保持原图拍摄方向'
        else:
            orbit = f'相机从原图机位向{"左" if yaw < 0 else "右"}环绕 {abs(yaw):g}°'
        height = '保持原图俯仰角度' if abs(pitch) < 1 else f'{"俯拍" if pitch > 0 else "仰拍"} {abs(pitch):g}°'
        lines.append(f'产品目标机位：以原图当前机位为 0°，{orbit}，{height}，采用{framing}。' +
                     (f'画面旋转 {roll:g}°。' if roll else '') +
                     ('使用鱼眼广角效果；边缘透视可能变形。' if view['fov'] >= 100 else '保持自然镜头透视。'))
        lines.append('相机围绕同一产品移动；不要镜像产品、平面拉斜原图或交换左右部件。优先依据已有真实多视角图；没有实拍的侧面与背面只能推测，保持已知结构、材质、颜色和标识一致。')
    return '\n'.join(lines)


def planar_geometry(source_mask, target_rgb, transform, tolerance=5):
    """Experimental same-view rectangle comparison after reliable feature pose."""
    import cv2
    if source_mask is None:
        return dict(status='unknown', reason='缺少原图产品蒙版，无法确认外轮廓')
    contours,_ = cv2.findContours(np.asarray(source_mask),cv2.RETR_EXTERNAL,cv2.CHAIN_APPROX_SIMPLE)
    if not contours:
        return dict(status='unknown',reason='原图产品轮廓为空')
    outline = max(contours,key=cv2.contourArea)
    quad = cv2.approxPolyDP(outline, .015*cv2.arcLength(outline,True), True)
    if len(quad)!=4 or not cv2.isContourConvex(quad):
        return dict(status='unknown',reason='原图未可靠识别四角，不适用矩形比例检查')
    predicted = cv2.transform(quad.astype('float32'),transform)[:,0,:]
    area = cv2.contourArea(predicted)
    edges = cv2.Canny(cv2.cvtColor(target_rgb,cv2.COLOR_RGB2GRAY),60,150)
    outlines,_ = cv2.findContours(edges,cv2.RETR_LIST,cv2.CHAIN_APPROX_SIMPLE)
    candidates=[]
    for contour in outlines:
        actual=cv2.approxPolyDP(contour,.015*cv2.arcLength(contour,True),True)
        if len(actual)!=4 or not cv2.isContourConvex(actual) or not .6*area<cv2.contourArea(actual)<1.4*area:
            continue
        pts=actual[:,0,:].astype('float32')
        permutations=[np.roll(ordered,i,axis=0) for ordered in (pts,pts[::-1]) for i in range(4)]
        best=min(permutations,key=lambda candidate:np.linalg.norm(candidate-predicted,axis=1).mean())
        error=float(np.linalg.norm(best-predicted,axis=1).mean())
        candidates.append((error,best))
    candidates.sort(key=lambda candidate:candidate[0])
    diagonal=math.sqrt(area)
    if not candidates or candidates[0][0]>.12*diagonal:
        return dict(status='unknown',reason='输出未可靠识别对应外框四角')
    # Edge thickness yields near-duplicate contours, which share the same
    # geometry; larger competing rectangles are genuinely ambiguous.
    best_error,actual=candidates[0]
    if len(candidates)>1 and candidates[1][0]-best_error<.01*diagonal and np.linalg.norm(candidates[1][1]-actual,axis=1).mean()>.02*diagonal:
        return dict(status='unknown',reason='输出有多个候选外框，需人工确认产品区域')
    expected_lengths=np.linalg.norm(np.roll(predicted,-1,axis=0)-predicted,axis=1)
    actual_lengths=np.linalg.norm(np.roll(actual,-1,axis=0)-actual,axis=1)
    relative=actual_lengths/np.maximum(expected_lengths,1)
    deviation=float((relative.max()/relative.min()-1)*100)
    return dict(status='failed' if deviation>tolerance else 'warning',
                scope='实验性同视角四角与边长一致性，不代表三维实测比例或 OCR 校验',
                edgeRatioDeviationPct=round(deviation,2),meanCornerErrorPx=round(best_error,2),
                sourceCorners=quad[:,0,:].tolist(),outputCorners=actual.tolist(),ratioTolerancePct=tolerance)


def report(context):
    return {k:context[k] for k in ('generatedAssets', 'usedReferenceIds', 'modelCapabilities', 'warnings', 'sourceRatio', 'sourceCanvasRatio', 'bbox', 'retryCount', 'costEstimate', 'appliedStrategy', 'detectedRois', 'normalizedDimensions', 'dimensions', 'geometryGuideUsed', 'omittedReferences')}


def composite(source, mask, background, feather=0):
    # Output adopts the source canvas, so there is no anisotropic product warp.
    if abs(background.width/background.height/(source.width/source.height)-1) > .03:
        raise ValueError('模型输出与原图画幅比例偏差超过 3%，已停止严格合成；请选择原图比例或兼容该比例的模型')
    background = background.convert('RGBA').resize(source.size, Image.Resampling.LANCZOS)
    if not 0 <= float(feather) <= 8:
        raise ValueError('蒙版羽化应为 0–8px')
    # Feather inward; it may never reveal product pixels outside the mask.
    softened = mask.filter(ImageFilter.GaussianBlur(float(feather))) if feather else mask
    blend = Image.fromarray(np.minimum(np.asarray(softened), np.asarray(mask)).astype('uint8'))
    output = Image.composite(source.convert('RGB'), background.convert('RGB'), blend).convert('RGBA')
    core = np.asarray(blend) == 255
    count = int(core.sum())
    if not count:
        raise ValueError('蒙版没有完全不透明的核心保护像素，无法验收严格保真；请调整蒙版或羽化')
    difference = np.abs(np.asarray(output.convert('RGB'), dtype=np.int16)[core] - np.asarray(source.convert('RGB'), dtype=np.int16)[core])
    error = int(difference.max())
    if error:
        raise ValueError('产品核心像素保护校验失败')
    return output, dict(status='passed', scope='本地合成核心 RGB 像素；不代表语义/OCR 或透明边缘融合已通过', protectedPixels=count, maxPixelError=error)


def composite_in_output(source, mask, background, feather=0, fit=False):
    """Composite a centred product; optionally fit its source canvas proportionally."""
    source_size = source.size
    if fit:
        source = ImageOps.contain(source, background.size, Image.Resampling.LANCZOS)
        mask = mask.resize(source.size, Image.Resampling.LANCZOS)
    if source.width > background.width or source.height > background.height:
        raise ValueError('Protect 输出画布小于原产品图，无法原像素合成；请选择足够大的输出尺寸或先准备较小产品副本')
    x, y = (background.width-source.width)//2, (background.height-source.height)//2
    patch, validation = composite(source, mask, background.crop((x,y,x+source.width,y+source.height)), feather)
    output = background.convert('RGBA')
    output.paste(patch,(x,y))
    validation.update(productOffset=[x,y], outputCanvasPreserved=True)
    if fit:
        validation.update(sourceSize=list(source_size), fittedSize=list(source.size), productResized=source.size != source_size,
                          scope='本地等比缩放后产品核心 RGB 像素；不代表原始分辨率、语义/OCR 或边缘融合已通过',
                          reason='商品按原比例缩放居中，已核对合成后的产品核心像素')
    return output, validation


def align_details(source, generated, mask, config):
    """Conservative planar same-view matching. Failure always skips restoration."""
    validation = dict(status='unknown', reason='缺少可靠的产品定位，不能判定几何、LOGO 或文字是否一致', restoration='skipped')
    if config['mode'] == 'view' or config['view'].get('mode', 'keep') != 'keep':
        validation['reason'] = '视角变化：不执行旧视角高频回填，不用外接框比例判畸变'
        return generated, validation
    if config.get('geometry') not in {'plane', 'box'}:
        validation['reason'] = '仅对同视角平面商品或盒体可见平面进行实验对齐；其他几何暂未能判断'
        return generated, validation
    try:
        import cv2
    except ImportError:
        validation['reason'] = '当前环境未安装可选 OpenCV；跳过特征对齐和自动细节恢复'
        return generated, validation
    src = np.asarray(source.convert('RGB'))
    dst = np.asarray(generated.convert('RGB'))
    scale = min(1, 1400/max(source.size))
    dscale = min(1, 1400/max(generated.size))
    small = cv2.resize(src, None, fx=scale, fy=scale)
    target = cv2.resize(dst, None, fx=dscale, fy=dscale)
    smask = cv2.resize(np.asarray(mask), (small.shape[1], small.shape[0]), interpolation=cv2.INTER_NEAREST) if mask else None
    orb = cv2.ORB_create(1800)
    a, da = orb.detectAndCompute(cv2.cvtColor(small, cv2.COLOR_RGB2GRAY), smask)
    b, db = orb.detectAndCompute(cv2.cvtColor(target, cv2.COLOR_RGB2GRAY), None)
    if da is None or db is None or len(a) < 12 or len(b) < 12:
        return generated, validation
    pairs = cv2.BFMatcher(cv2.NORM_HAMMING).knnMatch(da, db, k=2)
    matches = [p[0] for p in pairs if len(p)==2 and p[0].distance < .7*p[1].distance]
    if len(matches) < 16:
        return generated, validation
    p = np.float32([a[m.queryIdx].pt for m in matches])/scale
    q = np.float32([b[m.trainIdx].pt for m in matches])/dscale
    transform, inliers = cv2.estimateAffinePartial2D(p, q, method=cv2.RANSAC, ransacReprojThreshold=3/dscale)
    if transform is None or inliers is None:
        return generated, validation
    keep = inliers.ravel().astype(bool)
    confidence = float(keep.mean())
    spread = np.ptp(p[keep], axis=0)/np.array(source.size)
    angle = abs(math.degrees(math.atan2(transform[1,0], transform[0,0])))
    threshold = float(config.get('alignmentThreshold', .85))
    if not .7 <= threshold <= 1:
        raise ValueError('对齐阈值应为 0.7–1')
    validation.update(alignmentConfidence=confidence, matchedPoints=int(keep.sum()))
    if confidence < threshold or keep.sum() < 16 or min(spread) < .3 or angle > 8:
        validation['reason'] = '匹配置信度、覆盖区域或角度不足，禁止自动回填'
        return generated, validation
    predicted = cv2.transform(p[keep,None,:], transform)[:,0,:]
    residual = float(np.median(np.linalg.norm(predicted-q[keep],axis=1)))
    if residual*dscale > 2:
        validation['reason'] = '对齐残差过大，禁止自动回填'
        return generated, validation
    warped = cv2.warpAffine(src.astype('float32')/255, transform, generated.size)
    warped_mask = cv2.warpAffine(np.asarray(mask) if mask else np.full(src.shape[:2],255,'uint8'), transform, generated.size)
    support = cv2.erode(warped_mask, np.ones((7,7),'uint8')).astype('float32')/255
    feather = float(config.get('maskFeatherPx', 0))
    if feather:
        support = np.minimum(support, cv2.GaussianBlur(support, (0,0), feather))
    validation.update(status='warning', reason='同视角平面特征对齐可靠；语义、OCR、完整轮廓和精确比例仍需人工复核', medianResidualPx=residual)
    if config['validation'].get('enabled', True):
        geometry = planar_geometry(mask,dst,transform,float(config['validation'].get('ratioTolerancePct',5)))
        validation['geometry'] = geometry
        if geometry['status']=='failed':
            validation.update(status='failed',reason='实验外框检查发现边长相对变化，已跳过细节恢复；请核对原图与输出')
            return generated,validation
    if config['detail']['enabled'] and config['detail']['restoreMode'] == 'auto' and mask is not None:
        radius = float(config['detail']['highPassRadiusPx']) * math.hypot(transform[0,0],transform[1,0])
        high = warped-cv2.GaussianBlur(warped, (0,0), max(.5,radius))
        restored = np.clip(dst.astype('float32')/255 + float(config['detail']['restoreStrength'])*support[:,:,None]*high,0,1)
        validation['restoration'] = 'applied'
        return Image.fromarray(np.round(restored*255).astype('uint8')).convert('RGBA'), validation
    if config['detail']['restoreMode'] == 'auto' and mask is None:
        validation['reason'] += '；没有产品蒙版，已跳过细节恢复'
    return generated, validation
