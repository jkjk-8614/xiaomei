(function (root) {
    'use strict';

    const constrain = (value, min, max) => Math.min(max, Math.max(min, value));
    const rectangle = ({ x, y, w, h }) => ({ x, y, w, h });
    const px = value => value + 'px';

    function create(host) {
        const doc = root.document;
        const get = id => doc.getElementById(id);
        const stage = get('imageEditStage');
        const frame = get('cropCanvas');
        const source = get('cropImage');
        const box = get('cropBox');
        const expansion = get('outpaintFrame');
        const applyButton = get('imageEditApplyBtn');
        const cropStatus = get('imageCropStatus');
        const compressTools = get('imageCompressTools');
        const compressInputGroup = get('imageCompressInputGroup');
        const compressTargetInput = get('imageCompressTarget');
        const compressUnit = get('imageCompressUnit');
        const compressOriginal = get('imageCompressOriginal');
        const compressDimensions = get('imageCompressDimensions');
        const compressFormat = get('imageCompressFormat');
        const compressDeltaBadge = get('imageCompressDeltaBadge');
        const compressSlider = get('imageCompressSlider');
        const compressRatioReadout = get('imageCompressRatioReadout');
        const compressRatioPresets = get('imageCompressRatioPresets');
        const compressLimitGroup = get('imageCompressLimitGroup');
        const compressLimitPresets = get('imageCompressLimitPresets');
        const compressSummary = get('imageCompressSummary');
        const compressBeforeAfter = get('imageCompressBeforeAfter');
        const compressSavings = get('imageCompressSavings');
        const compressBarFill = get('imageCompressBarFill');
        const compressStrategyNote = get('imageCompressStrategyNote');
        const compressQuickFix = get('imageCompressQuickFix');
        const compressQuickFixBtn = get('imageCompressQuickFixBtn');
        const compressZoomOutBtn = get('compressZoomOutBtn');
        const compressZoomInBtn = get('compressZoomInBtn');
        const compressZoomResetBtn = get('compressZoomResetBtn');
        const compressZoomFitBtn = get('compressZoomFitBtn');
        const ratioButtons = frame.closest('#imageEditModal').querySelectorAll('[data-crop-ratio]');
        const geometry = root.XiaomeiImageEditGeometry;
        const fitRatio = root.XiaomeiCanvasEditorCore.cropRatioFromPreset;
        const MAX_COMPRESS_BYTES = 50000000;
        const LIMIT_PRESET_CANDIDATES = [
            { bytes: 20000, value: 20, unit: 1000, label: '20 KB' },
            { bytes: 50000, value: 50, unit: 1000, label: '50 KB' },
            { bytes: 100000, value: 100, unit: 1000, label: '100 KB' },
            { bytes: 200000, value: 200, unit: 1000, label: '200 KB' },
            { bytes: 300000, value: 300, unit: 1000, label: '300 KB' },
            { bytes: 500000, value: 500, unit: 1000, label: '500 KB' },
            { bytes: 1000000, value: 1, unit: 1000000, label: '1 MB' },
            { bytes: 2000000, value: 2, unit: 1000000, label: '2 MB' },
            { bytes: 3000000, value: 3, unit: 1000000, label: '3 MB' },
            { bytes: 5000000, value: 5, unit: 1000000, label: '5 MB' },
            { bytes: 10000000, value: 10, unit: 1000000, label: '10 MB' },
            { bytes: 20000000, value: 20, unit: 1000000, label: '20 MB' }
        ];
        let base;
        let scale = 1;
        let preset = 'free';
        let gesture;
        let load;
        let timer;
        let lastCompressUnit = Number(compressUnit?.value) || 1000;
        let renderedLimitKey = '';
        let compressLastError = '';
        let compressSuggestedMinBytes = 0;
        const submitting = new WeakSet();
        const expanding = () => host.mode() === 'outpaint';

        function displaySize() {
            const width = source.clientWidth;
            const height = source.clientHeight;
            if (width > 2 && height > 2) return { w: width, h: height };
            return {
                w: Math.max(1, Math.round((base?.w || source.naturalWidth || 1) * scale)),
                h: Math.max(1, Math.round((base?.h || source.naturalHeight || 1) * scale))
            };
        }

        function refit(force = false) {
            if (base && !force) return;
            const width = source.naturalWidth;
            const height = source.naturalHeight;
            if (!width || !height) return;
            const mode = host.mode();
            const ocr = mode === 'ocr';
            const compressing = mode === 'compress';
            const outpaint = mode === 'outpaint';
            const paddingX = ocr ? 64 : compressing ? 48 : outpaint ? 64 : 44;
            const paddingY = ocr ? 64 : compressing ? 96 : outpaint ? 64 : 44;
            const stageW = stage.clientWidth;
            const stageH = stage.clientHeight;
            const hasStage = stageW > 64 && stageH > 64;
            const maxW = hasStage
                ? Math.min(ocr ? 760 : 1400, Math.max(120, stageW - paddingX))
                : Math.min(1300, Math.max(120, root.innerWidth - 100));
            const maxH = hasStage
                ? Math.min(ocr ? 760 : 960, Math.max(120, stageH - paddingY))
                : Math.min(840, Math.max(120, root.innerHeight - 260));
            const fit = Math.min(Math.max(1, maxW) / width, Math.max(1, maxH) / height);
            base = { w: Math.max(1, Math.round(width * fit)), h: Math.max(1, Math.round(height * fit)) };
        }

        function position(element, { x, y, w, h }) {
            Object.assign(element.style, { left: px(x), top: px(y), width: px(w), height: px(h) });
        }

        function outpaintSize() {
            const state = host.state();
            if (!state) return { w: 1, h: 1 };
            const display = displaySize();
            return {
                w: Math.max(1, Math.round(state.w * (source.naturalWidth || 1) / display.w)),
                h: Math.max(1, Math.round(state.h * (source.naturalHeight || 1) / display.h))
            };
        }

        function outpaintOutputInfo() {
            const state = host.state();
            if (!state || !source.naturalWidth || !source.naturalHeight) return null;
            const display = displaySize();
            const region = geometry.boundExpansion(state, display);
            const rawW = Math.max(1, Math.round(region.w * source.naturalWidth / display.w));
            const rawH = Math.max(1, Math.round(region.h * source.naturalHeight / display.h));
            const resolution = String(host.outpaint?.()?.resolution || 'auto').toLowerCase();
            const target = { '1k': 1024, '2k': 2048, '4k': 3840 }[resolution] || 0;
            const ratioScale = target > 0 ? target / Math.max(rawW, rawH) : 1;
            const outW = Math.max(1, Math.round(rawW * ratioScale));
            const outH = Math.max(1, Math.round(rawH * ratioScale));
            const exceedsMax = outW * outH > 24000000 || Math.max(outW, outH) > 16384;
            const warning = exceedsMax || (resolution === 'auto' && host.exceedsFourK(outW, outH));
            return {
                sourceW: source.naturalWidth,
                sourceH: source.naturalHeight,
                rawW,
                rawH,
                outW,
                outH,
                resolution,
                region,
                display,
                warning,
                exceedsMax
            };
        }

        function paint() {
            const state = host.state();
            if (!state) return;
            const outpaint = expanding();
            frame.style.width = outpaint ? px(Math.round(state.w)) : '';
            frame.style.height = outpaint ? px(Math.round(state.h)) : '';
            source.style.position = outpaint ? 'absolute' : '';
            for (const layer of [source, get('editDrawCanvas'), get('editTextCanvas')]) {
                layer.style.left = outpaint ? px(Math.round(state.x)) : '';
                layer.style.top = outpaint ? px(Math.round(state.y)) : '';
            }
            const visible = outpaint ? { ...state, x: 0, y: 0 } : state;
            position(box, visible);
            position(expansion, visible);
            const info = outpaint ? outpaintOutputInfo() : null;
            const { w, h } = info ? { w: info.outW, h: info.outH } : outpaintSize();
            frame.classList.toggle('outpaint-warning', Boolean(outpaint && info?.warning));
            if (outpaint) {
                const resEl = get('outpaintResolution');
                if (resEl) resEl.textContent = w + ' x ' + h;
                host.outpaintChanged?.(info);
            }
        }

        function overflow() {
            const bounds = frame.getBoundingClientRect();
            stage.classList.toggle('overflow-x', bounds.width + 36 > stage.clientWidth);
            stage.classList.toggle('overflow-y', bounds.height + 36 > stage.clientHeight);
        }

        function compressionTarget() {
            return Math.floor(compressTargetInput.valueAsNumber * Number(compressUnit.value));
        }

        function formatCompressNumber(value, unitValue) {
            if (!Number.isFinite(value) || value <= 0) return '';
            let decimals = 2;
            if (unitValue >= 1000000) {
                decimals = value >= 10 ? 2 : value >= 0.1 ? 4 : 6;
            } else {
                decimals = value >= 100 ? 1 : value >= 1 ? 2 : 4;
            }
            const rounded = Number(value.toFixed(decimals));
            return rounded > 0 ? String(rounded) : String(Number(value.toPrecision(3)));
        }

        function setCompressionValueFromBytes(bytes, preferredUnit = null) {
            const safeBytes = Math.max(1, Math.min(MAX_COMPRESS_BYTES, Math.floor(bytes)));
            const unitValue = preferredUnit || (safeBytes >= 1000000 ? 1000000 : 1000);
            compressUnit.value = String(unitValue);
            lastCompressUnit = unitValue;
            compressTargetInput.value = formatCompressNumber(safeBytes / unitValue, unitValue);
        }

        function detectImageFormat(blob, item) {
            const mime = String(blob?.type || item?.mime || '').toLowerCase();
            if (mime.includes('png')) return 'PNG';
            if (mime.includes('jpeg') || mime.includes('jpg')) return 'JPG';
            if (mime.includes('webp')) return 'WEBP';
            if (mime.includes('gif')) return 'GIF';
            if (mime.includes('avif')) return 'AVIF';
            if (mime.includes('bmp')) return 'BMP';
            if (mime.includes('svg')) return 'SVG';
            const sourceName = String(item?.name || item?.url || '').split('?')[0];
            const extMatch = sourceName.match(/\.([a-z0-9]{2,5})$/i);
            if (!extMatch) return '—';
            const ext = extMatch[1].toUpperCase();
            return ext === 'JPEG' ? 'JPG' : ext;
        }

        function clearCompressFeedback() {
            compressLastError = '';
            compressSuggestedMinBytes = 0;
        }

        function parseSuggestedMinimumBytes(message) {
            const text = String(message || '');
            const match = text.match(/最小体积为\s*(\d+(?:\.\d+)?)\s*(KB|MB)/i);
            if (!match) return 0;
            const amount = Number(match[1]);
            const multiplier = match[2].toUpperCase() === 'MB' ? 1000000 : 1000;
            const bytes = Math.ceil(amount * multiplier);
            return Number.isSafeInteger(bytes) && bytes > 0 && bytes <= MAX_COMPRESS_BYTES ? bytes : 0;
        }

        function setCropStatus(text, tone = '') {
            cropStatus.textContent = text || '';
            if (tone && text) cropStatus.dataset.tone = tone;
            else delete cropStatus.dataset.tone;
        }

        function syncLimitPresetButtons(blobSize) {
            if (!compressLimitGroup || !compressLimitPresets) return;
            const key = blobSize ? String(blobSize) : '';
            if (key === renderedLimitKey) return;
            renderedLimitKey = key;
            compressLimitPresets.innerHTML = '';
            if (!blobSize) {
                compressLimitGroup.hidden = true;
                return;
            }
            const eligible = LIMIT_PRESET_CANDIDATES.filter(item => item.bytes < blobSize && item.bytes <= MAX_COMPRESS_BYTES);
            const selected = eligible.slice(-4);
            if (!selected.length) {
                compressLimitGroup.hidden = true;
                return;
            }
            compressLimitGroup.hidden = false;
            for (const item of selected) {
                const button = doc.createElement('button');
                button.type = 'button';
                button.className = 'compress-preset-btn';
                button.dataset.compressLimitBytes = String(item.bytes);
                button.dataset.compressLimitValue = String(item.value);
                button.dataset.compressLimitUnit = String(item.unit);
                button.textContent = item.label;
                compressLimitPresets.appendChild(button);
            }
        }

        function setCompressApplyBusy(busy) {
            if (host.mode() !== 'compress') return;
            applyButton.classList.toggle('is-busy', busy);
            const icon = busy ? 'loader-2' : 'minimize-2';
            const text = host.label(busy ? 'smart.compressApplying' : 'smart.compressApply');
            const labelSpan = applyButton.querySelector('span');
            const iconEl = applyButton.querySelector('svg, i');
            if (labelSpan && labelSpan.textContent === text && iconEl && applyButton.dataset.compressIcon === icon) return;
            applyButton.dataset.compressIcon = icon;
            applyButton.replaceChildren();
            const iconNode = doc.createElement('i');
            iconNode.dataset.lucide = icon;
            iconNode.className = 'w-4 h-4';
            const spanNode = doc.createElement('span');
            spanNode.textContent = text;
            applyButton.append(iconNode, spanNode);
            root.lucide?.createIcons?.();
        }

        function compressionControls() {
            if (host.mode() !== 'compress') return;
            const job = load;
            const busy = submitting.has(host.state());
            if (ready() && !job.compression) {
                const controller = new AbortController();
                job.compression = { controller };
                const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(60000)]);
                root.fetch(host.urls(host.current().image)[0], { signal }).then(response => {
                    if (!response.ok) throw new Error();
                    return response.blob();
                }).then(blob => {
                    if (!blob.size) throw new Error();
                    job.compression.blob = blob;
                    if (load === job && !compressTargetInput.value) {
                        const defaultBytes = Math.max(1, Math.min(MAX_COMPRESS_BYTES, Math.floor(blob.size / 2)));
                        const clampedDefault = blob.size > 1 ? Math.min(blob.size - 1, defaultBytes) : 1;
                        setCompressionValueFromBytes(clampedDefault);
                    }
                }).catch(() => {
                    job.compression.failed = true;
                }).finally(() => {
                    if (load === job) compressionControls();
                });
            }
            const blob = job?.compression?.blob;
            const failed = Boolean(job?.failed || job?.compression?.failed);
            const loading = !blob && !failed;
            const target = compressionTarget();
            const valid = Number.isSafeInteger(target) && target > 0 && target <= MAX_COMPRESS_BYTES;
            const alreadySmall = Boolean(blob && valid && blob.size <= target);
            const actionable = Boolean(blob && valid && !alreadySmall);

            compressTools?.classList.toggle('is-loading', loading);
            compressInputGroup?.classList.toggle('is-disabled', busy || !blob);
            compressTargetInput.disabled = compressUnit.disabled = busy || !blob;
            if (compressSlider) compressSlider.disabled = busy || !blob;
            syncLimitPresetButtons(blob?.size || 0);

            if (compressOriginal) {
                compressOriginal.textContent = blob ? host.sizeLabel(blob.size) : '—';
            }
            if (compressDimensions) {
                const w = source.naturalWidth || host.current().image?.natural_w || 0;
                const h = source.naturalHeight || host.current().image?.natural_h || 0;
                compressDimensions.textContent = w && h ? `${w} × ${h}` : '—';
            }
            if (compressFormat) {
                compressFormat.textContent = blob ? detectImageFormat(blob, host.current().image) : '—';
            }

            const ratioButtonsList = compressRatioPresets ? [...compressRatioPresets.querySelectorAll('[data-compress-ratio]')] : [];
            const limitButtonsList = compressLimitPresets ? [...compressLimitPresets.querySelectorAll('[data-compress-limit-bytes]')] : [];
            for (const btn of ratioButtonsList) {
                const ratio = Number(btn.dataset.compressRatio);
                const expectedBytes = blob ? Math.max(1, Math.min(blob.size - 1, Math.min(MAX_COMPRESS_BYTES, Math.round(blob.size * ratio)))) : 0;
                btn.disabled = busy || !blob || blob.size <= 1;
                const matched = actionable && expectedBytes > 0 && Math.abs(target - expectedBytes) <= Math.max(1000, blob.size * 0.015);
                btn.classList.toggle('active', matched);
            }
            for (const btn of limitButtonsList) {
                const limitBytes = Number(btn.dataset.compressLimitBytes);
                btn.disabled = busy || !blob || blob.size <= limitBytes;
                btn.classList.toggle('active', actionable && target === limitBytes);
            }

            if (compressSlider && compressRatioReadout) {
                if (blob && valid) {
                    const exactPct = (target / blob.size) * 100;
                    const clampedPct = constrain(Math.round(exactPct), 5, 95);
                    compressSlider.value = String(clampedPct);
                    const sliderFill = ((clampedPct - 5) / 90) * 100;
                    compressSlider.style.setProperty('--compress-slider-pct', `${sliderFill}%`);
                    compressRatioReadout.textContent = exactPct >= 100 ? '≥ 100%' : exactPct < 1 ? '< 1%' : `${Math.round(exactPct)}%`;
                } else {
                    compressSlider.value = '50';
                    compressSlider.style.setProperty('--compress-slider-pct', '50%');
                    compressRatioReadout.textContent = '—';
                }
            }

            const inputState = !blob || busy ? '' : !valid || compressLastError ? 'error' : alreadySmall ? 'warning' : '';
            if (compressInputGroup) {
                if (inputState) compressInputGroup.dataset.state = inputState;
                else delete compressInputGroup.dataset.state;
            }

            const aggressive = actionable && (target / blob.size < 0.15 || (target < 15000 && blob.size > 30000));
            if (compressDeltaBadge) {
                if (actionable) {
                    const savedPct = Math.max(1, Math.min(99, Math.round((1 - target / blob.size) * 100)));
                    compressDeltaBadge.hidden = false;
                    compressDeltaBadge.textContent = host.label('smart.compressDeltaSave').replace('{percent}', String(savedPct));
                    if (aggressive) compressDeltaBadge.dataset.tone = 'warning';
                    else delete compressDeltaBadge.dataset.tone;
                } else {
                    compressDeltaBadge.hidden = true;
                    delete compressDeltaBadge.dataset.tone;
                }
            }

            if (compressSummary && compressBeforeAfter && compressSavings && compressBarFill && compressStrategyNote) {
                if (actionable) {
                    const savedBytes = Math.max(0, blob.size - target);
                    const fillPct = constrain(Math.round((target / blob.size) * 100), 4, 100);
                    const dims = source.naturalWidth && source.naturalHeight ? `${source.naturalWidth} × ${source.naturalHeight}` : '';
                    const fmt = detectImageFormat(blob, host.current().image);
                    compressSummary.hidden = false;
                    compressBeforeAfter.textContent = host.label('smart.compressTargetRange')
                        .replace('{before}', host.sizeLabel(blob.size))
                        .replace('{after}', host.sizeLabel(target));
                    compressSavings.textContent = host.label('smart.compressSaveBytes').replace('{saved}', host.sizeLabel(savedBytes));
                    compressBarFill.style.width = `${fillPct}%`;
                    if (aggressive) {
                        compressBarFill.dataset.tone = 'warning';
                        compressStrategyNote.dataset.tone = 'warning';
                        compressStrategyNote.textContent = host.label('smart.compressStrategyAggressive');
                    } else {
                        delete compressBarFill.dataset.tone;
                        delete compressStrategyNote.dataset.tone;
                        const strategyKey = fmt === 'PNG' ? 'smart.compressStrategyPng' : 'smart.compressStrategyLossy';
                        compressStrategyNote.textContent = host.label(strategyKey).replace('{dims}', dims || '—');
                    }
                } else {
                    compressSummary.hidden = true;
                }
            }

            if (compressQuickFix && compressQuickFixBtn) {
                const showFix = Boolean(blob && !busy && compressLastError && compressSuggestedMinBytes > 0 && compressSuggestedMinBytes < blob.size);
                compressQuickFix.hidden = !showFix;
                if (showFix) {
                    compressQuickFixBtn.textContent = host.label('smart.compressUseMinSize').replace('{size}', host.sizeLabel(compressSuggestedMinBytes));
                }
            }

            applyButton.disabled = busy || !actionable;
            setCompressApplyBusy(busy);
            if (busy) return;
            if (failed) setCropStatus(host.label('smart.compressSourceFailed'), 'error');
            else if (!blob) setCropStatus(host.label('smart.compressLoading'), 'loading');
            else if (!valid) setCropStatus(host.label('smart.compressInvalidTarget'), 'error');
            else if (alreadySmall) setCropStatus(host.label('smart.compressAlreadySmall'), 'warning');
            else if (compressLastError) setCropStatus(compressLastError, 'error');
            else setCropStatus('', '');
        }

        compressTargetInput.addEventListener('input', () => {
            clearCompressFeedback();
            compressionControls();
        });
        compressTargetInput.addEventListener('keydown', event => {
            if (event.key !== 'Enter' || host.mode() !== 'compress') return;
            if (!applyButton.disabled) {
                event.preventDefault();
                apply('compress');
            }
        });
        compressUnit.addEventListener('change', () => {
            const nextUnit = Number(compressUnit.value) || 1000;
            const prevUnit = lastCompressUnit || nextUnit;
            if (prevUnit !== nextUnit) {
                const raw = compressTargetInput.valueAsNumber;
                if (Number.isFinite(raw) && raw > 0) {
                    const converted = (raw * prevUnit) / nextUnit;
                    compressTargetInput.value = formatCompressNumber(converted, nextUnit);
                }
                lastCompressUnit = nextUnit;
            }
            clearCompressFeedback();
            compressionControls();
        });
        compressSlider?.addEventListener('input', () => {
            const blob = load?.compression?.blob;
            if (!blob || blob.size <= 1) return;
            const pct = Number(compressSlider.value);
            if (!Number.isFinite(pct)) return;
            const targetBytes = Math.max(1, Math.min(blob.size - 1, Math.min(MAX_COMPRESS_BYTES, Math.round((blob.size * pct) / 100))));
            const currentUnit = Number(compressUnit.value) || 1000;
            const unitToUse = currentUnit === 1000000 && targetBytes < 10000 ? 1000 : currentUnit;
            setCompressionValueFromBytes(targetBytes, unitToUse);
            clearCompressFeedback();
            compressionControls();
        });
        compressRatioPresets?.addEventListener('click', event => {
            const button = event.target.closest('[data-compress-ratio]');
            const blob = load?.compression?.blob;
            if (!button || button.disabled || !blob || blob.size <= 1) return;
            const ratio = Number(button.dataset.compressRatio);
            if (!Number.isFinite(ratio) || ratio <= 0) return;
            const targetBytes = Math.max(1, Math.min(blob.size - 1, Math.min(MAX_COMPRESS_BYTES, Math.round(blob.size * ratio))));
            setCompressionValueFromBytes(targetBytes);
            clearCompressFeedback();
            compressionControls();
        });
        compressLimitPresets?.addEventListener('click', event => {
            const button = event.target.closest('[data-compress-limit-bytes]');
            const blob = load?.compression?.blob;
            if (!button || button.disabled || !blob) return;
            const unitValue = Number(button.dataset.compressLimitUnit) || 1000;
            const val = button.dataset.compressLimitValue;
            compressUnit.value = String(unitValue);
            lastCompressUnit = unitValue;
            compressTargetInput.value = val;
            clearCompressFeedback();
            compressionControls();
        });
        compressQuickFixBtn?.addEventListener('click', () => {
            const blob = load?.compression?.blob;
            if (!blob || !compressSuggestedMinBytes || compressSuggestedMinBytes >= blob.size) return;
            setCompressionValueFromBytes(compressSuggestedMinBytes);
            clearCompressFeedback();
            compressionControls();
        });
        compressZoomOutBtn?.addEventListener('click', () => zoomBy(1 / 1.25));
        compressZoomInBtn?.addEventListener('click', () => zoomBy(1.25));
        compressZoomResetBtn?.addEventListener('click', () => resetZoom());
        compressZoomFitBtn?.addEventListener('click', () => resetZoom());
        root.addEventListener('resize', () => {
            if (host.visible() && host.mode() !== 'preview' && ready() && Math.abs(scale - 1) < 0.001) {
                refit(true);
                applyZoom();
            }
        });

        function setRegion(rect) {
            const state = host.state();
            if (!state) return;
            const bound = expanding() ? geometry.boundExpansion : geometry.boundCrop;
            Object.assign(state, bound(rect, displaySize()));
            paint();
        }

        function applyZoom(factor) {
            if (!ready()) return;
            refit();
            if (!base) return;
            const before = displaySize();
            const size = root.XiaomeiCanvasEditorCore.imageEditZoomSize(base.w, base.h, scale);
            Object.assign(source.style, { width: px(size.width), height: 'auto', maxWidth: 'none', maxHeight: 'none' });
            const after = displaySize();
            const state = host.state();
            if (state) {
                const sx = factor || after.w / before.w;
                const sy = factor || after.h / before.h;
                setRegion({ x: Math.round(state.x * sx), y: Math.round(state.y * sy),
                    w: Math.round(state.w * sx), h: Math.round(state.h * sy) });
            }
            host.resizeDrawing();
            if (host.mode() === 'grid') host.refreshGrid();
            overflow();
            if (compressZoomOutBtn) compressZoomOutBtn.disabled = scale <= 0.16;
            if (compressZoomInBtn) compressZoomInBtn.disabled = scale >= 5.95;
            host.zoomChanged();
        }

        function zoomBy(factor) {
            if (!ready() || !Number.isFinite(factor) || factor <= 0) return;
            const previous = scale;
            scale = constrain(scale * factor, 0.15, 6);
            const ratio = scale / previous;
            if (Math.abs(ratio - 1) < 0.0001) return;
            const centerX = stage.clientWidth / 2;
            const centerY = stage.clientHeight / 2;
            const nextLeft = (stage.scrollLeft + centerX) * ratio - centerX;
            const nextTop = (stage.scrollTop + centerY) * ratio - centerY;
            applyZoom(ratio);
            stage.scrollLeft = Math.max(0, nextLeft);
            stage.scrollTop = Math.max(0, nextTop);
        }

        function fitOutpaintView() {
            if (!ready() || !expanding()) return;
            const state = host.state();
            if (!state || state.w < 2 || state.h < 2) return;
            const stageW = stage.clientWidth;
            const stageH = stage.clientHeight;
            if (stageW <= 120 || stageH <= 120) return;
            const availW = Math.max(140, stageW - 96);
            const availH = Math.max(140, stageH - 116);
            const fitFactor = Math.min((availW * 0.88) / state.w, (availH * 0.88) / state.h);
            const nextScale = constrain(scale * fitFactor, 0.15, 2.5);
            const factor = nextScale / scale;
            if (Math.abs(factor - 1) > 0.02) {
                scale = nextScale;
                applyZoom(factor);
            } else {
                overflow();
                host.zoomChanged();
            }
            stage.scrollLeft = stage.scrollTop = 0;
        }

        function resetZoom() {
            if (expanding()) {
                fitOutpaintView();
                return;
            }
            scale = 1;
            applyZoom();
            stage.scrollLeft = stage.scrollTop = 0;
        }

        function wheel(event) {
            const previous = scale;
            scale = constrain(scale * (event.deltaY < 0 ? 1.12 : 1 / 1.12), 0.15, 6);
            const factor = scale / previous;
            const rect = stage.getBoundingClientRect();
            const uiX = rect.width / Math.max(1, stage.offsetWidth);
            const uiY = rect.height / Math.max(1, stage.offsetHeight);
            const x = (event.clientX - rect.left) / (uiX || 1);
            const y = (event.clientY - rect.top) / (uiY || 1);
            const nextLeft = (stage.scrollLeft + x) * factor - x;
            const nextTop = (stage.scrollTop + y) * factor - y;
            if (host.gridJoin()) {
                host.refreshGrid();
                overflow();
                host.zoomChanged();
            } else applyZoom(factor);
            stage.scrollLeft = nextLeft;
            stage.scrollTop = nextTop;
        }

        function syncRatio() {
            for (const button of ratioButtons) {
                button.classList.toggle('active', button.dataset.cropRatio === preset);
            }
        }

        function resetCrop() {
            if (!ready()) return;
            const size = displaySize();
            const initial = { x: Math.round(size.w * 0.08), y: Math.round(size.h * 0.08),
                w: Math.round(size.w * 0.84), h: Math.round(size.h * 0.84) };
            const ratio = fitRatio(preset, displaySize);
            setRegion(ratio ? geometry.fittedCrop(initial, size, ratio) : initial);
        }

        function fitOutpaint() {
            if (!ready()) return;
            const source = displaySize();
            const { ratio, scale: outpaintScale } = host.outpaint();
            const w = source.w * outpaintScale, h = source.h * outpaintScale;
            const size = ratio ? { w: Math.max(w, h * ratio), h: Math.max(h, w / ratio) } : { w, h };
            const width = Math.max(source.w, Math.round(size.w));
            const height = Math.max(source.h, Math.round(size.h));
            setRegion({ w: width, h: height, x: Math.round((width - source.w) / 2), y: Math.round((height - source.h) / 2) });
            fitOutpaintView();
            overflow();
        }

        function centerOutpaintSource() {
            if (!ready() || !expanding()) return;
            const state = host.state();
            if (!state) return;
            const bounds = displaySize();
            const w = Math.max(bounds.w, Math.round(state.w));
            const h = Math.max(bounds.h, Math.round(state.h));
            setRegion({ w, h, x: Math.round((w - bounds.w) / 2), y: Math.round((h - bounds.h) / 2) });
        }

        for (const button of ratioButtons) {
            button.addEventListener('click', event => {
                event.stopPropagation();
                preset = button.dataset.cropRatio || 'free';
                syncRatio();
                const state = host.state();
                const ratio = fitRatio(preset, displaySize);
                if (state && host.mode() === 'crop' && ratio) setRegion(geometry.fittedCrop(state, displaySize(), ratio));
            });
        }

        function cropHandle(event) {
            const explicit = event.target.closest('[data-crop-handle]')?.dataset.cropHandle;
            if (explicit) return 'crop-' + explicit;
            if (host.mode() !== 'crop') return 'move';
            const rect = box.getBoundingClientRect();
            const near = 16;
            const vertical = event.clientY - rect.top <= near ? 'n' : rect.bottom - event.clientY <= near ? 's' : '';
            const horizontal = event.clientX - rect.left <= near ? 'w' : rect.right - event.clientX <= near ? 'e' : '';
            return vertical || horizontal ? 'crop-' + vertical + horizontal : 'move';
        }

        function finish(id = gesture?.id) {
            if (!gesture || gesture.id !== id) return;
            gesture = null;
            frame.classList.remove('dragging-image', 'snap-x', 'snap-y');
            stage.classList.remove('is-panning-active');
            if (stage.hasPointerCapture?.(id)) stage.releasePointerCapture(id);
        }

        stage.addEventListener('pointerdown', event => {
            const state = host.state();
            const target = event.target;
            if (!state || host.mode() === 'preview' || gesture || event.button !== 0) return;
            let action;
            if (host.panning?.()) {
                if (target.closest('.image-edit-actions, .preview-tools-overlay, .preview-download-overlay')) return;
                action = 'scroll';
            } else if (expanding() && (expansion.contains(target) || target === source)) {
                action = target.closest('[data-outpaint-handle]')?.dataset.outpaintHandle;
                action = action ? 'outpaint-' + action : 'image';
            } else if (box.contains(target)) {
                action = cropHandle(event);
            } else {
                if (target.closest('.image-edit-actions, .preview-tools-overlay, .preview-download-overlay, .crop-handle')) return;
                if (host.mode() !== 'crop' && target.closest('#editDrawCanvas, #editTextCanvas, .edit-text-inline')) return;
                if (stage.scrollWidth <= stage.clientWidth && stage.scrollHeight <= stage.clientHeight) return;
                action = 'scroll';
            }
            const display = displaySize();
            const area = source.getBoundingClientRect();
            const stageRect = stage.getBoundingClientRect();
            const sx = action === 'scroll' ? stageRect.width / stage.offsetWidth : area.width / display.w;
            const sy = action === 'scroll' ? stageRect.height / stage.offsetHeight : area.height / display.h;
            gesture = { id: event.pointerId, action, state, mode: host.mode(), start: rectangle(state),
                x: event.clientX, y: event.clientY, sx: sx || 1, sy: sy || 1,
                left: stage.scrollLeft, top: stage.scrollTop, alt: event.altKey };
            event.preventDefault();
            event.stopPropagation();
            stage.setPointerCapture?.(event.pointerId);
            frame.classList.toggle('dragging-image', action === 'image');
            stage.classList.toggle('is-panning-active', action === 'scroll');
        });

        stage.addEventListener('pointermove', event => {
            if (!gesture || gesture.id !== event.pointerId) return;
            const { state, mode, start, action } = gesture;
            if (host.state() !== state || host.mode() !== mode) {
                finish();
                return;
            }
            const dx = (event.clientX - gesture.x) / gesture.sx;
            const dy = (event.clientY - gesture.y) / gesture.sy;
            if (action === 'scroll') {
                stage.scrollLeft = gesture.left - dx;
                stage.scrollTop = gesture.top - dy;
                return;
            }
            const bounds = displaySize();
            const next = action.startsWith('outpaint-')
                ? root.XiaomeiOutpaintGeometry.resize(start, bounds, action.slice(9), dx, dy, gesture.alt, host.outpaint().ratio)
                : geometry.dragBox(start, bounds, action, dx, dy, fitRatio(preset, displaySize), expanding());
            if (expanding() && action === 'image') {
                const centerX = (next.w - bounds.w) / 2;
                const centerY = (next.h - bounds.h) / 2;
                const snapX = !event.shiftKey && next.w - bounds.w > 2 && Math.abs(next.x - centerX) <= 6;
                const snapY = !event.shiftKey && next.h - bounds.h > 2 && Math.abs(next.y - centerY) <= 6;
                if (snapX) next.x = Math.round(centerX);
                if (snapY) next.y = Math.round(centerY);
                frame.classList.toggle('snap-x', snapX);
                frame.classList.toggle('snap-y', snapY);
            } else {
                frame.classList.remove('snap-x', 'snap-y');
            }
            setRegion(next);
            if (expanding()) overflow();
        });

        for (const event of ['pointerup', 'pointercancel', 'lostpointercapture']) {
            stage.addEventListener(event, event => finish(event.pointerId));
        }

        function stop() {
            finish();
            root.clearTimeout(timer);
            load?.compression?.controller.abort();
            load = null;
            base = null;
            scale = 1;
            preset = 'free';
            compressTargetInput.value = '';
            compressUnit.selectedIndex = 0;
            lastCompressUnit = Number(compressUnit.value) || 1000;
            renderedLimitKey = '';
            clearCompressFeedback();
            compressTools?.classList.remove('is-loading');
            if (compressInputGroup) {
                compressInputGroup.classList.remove('is-disabled');
                delete compressInputGroup.dataset.state;
            }
            if (compressOriginal) compressOriginal.textContent = '—';
            if (compressDimensions) compressDimensions.textContent = '—';
            if (compressFormat) compressFormat.textContent = '—';
            if (compressDeltaBadge) {
                compressDeltaBadge.hidden = true;
                delete compressDeltaBadge.dataset.tone;
            }
            if (compressSlider) {
                compressSlider.value = '50';
                compressSlider.style.setProperty('--compress-slider-pct', '50%');
            }
            if (compressRatioReadout) compressRatioReadout.textContent = '50%';
            if (compressLimitGroup) compressLimitGroup.hidden = true;
            if (compressLimitPresets) compressLimitPresets.innerHTML = '';
            if (compressSummary) compressSummary.hidden = true;
            if (compressQuickFix) compressQuickFix.hidden = true;
            if (compressZoomOutBtn) compressZoomOutBtn.disabled = false;
            if (compressZoomInBtn) compressZoomInBtn.disabled = false;
            syncRatio();
            source.onload = source.onerror = null;
            source.removeAttribute('src');
            source.removeAttribute('crossorigin');
            delete source.dataset.proxyFallbackTried;
            for (const key of ['width', 'height', 'maxWidth', 'maxHeight', 'position', 'left', 'top']) source.style[key] = '';
            applyButton.disabled = false;
            applyButton.classList.remove('is-busy');
            delete applyButton.dataset.compressIcon;
            setCropStatus('', '');
        }

        function stillOpen(state) {
            return host.state() === state && host.visible();
        }

        function loadSource(item) {
            const urls = [...new Set(host.urls(item).filter(Boolean))];
            const state = host.state();
            const job = { state, owner: host.owner(), uri: item.url, ready: false };
            load = job;
            const current = () => load === job && stillOpen(state) && host.owner() === job.owner && host.current().image?.url === job.uri;

            function tryUrl(index) {
                if (!current()) return;
                if (!urls[index]) {
                    job.failed = true;
                    if (host.mode() === 'crop') cropStatus.textContent = host.label('smart.cropSourceFailed');
                    compressionControls();
                    return;
                }
                const url = urls[index];
                source.onload = () => {
                    if (!current() || source.getAttribute('src') !== url || !source.naturalWidth) return;
                    source.onload = source.onerror = null;
                    job.ready = true;
                    cropStatus.textContent = '';
                    refit(true);
                    host.loaded(index === 0, source.naturalWidth, source.naturalHeight);
                    compressionControls();
                };
                source.onerror = () => tryUrl(index + 1);
                source.src = url;
            }
            // Let the visible preview request begin before decoding the editor image.
            timer = root.setTimeout(() => tryUrl(0), 0);
        }

        function ready() {
            return load?.ready && stillOpen(load.state) && host.owner() === load.owner
                && host.current().image?.url === load.uri && source.naturalWidth > 0 && source.naturalHeight > 0;
        }

        async function apply(mode) {
            const state = host.state();
            if (!state || submitting.has(state)) return;
            const current = host.current();
            const cropping = mode === 'crop';
            const compressing = mode === 'compress';
            if (cropping) {
                if (!current.node || !current.image || !ready()) {
                    const key = !current.node ? 'smart.cropNodeMissing'
                        : !current.image ? 'smart.cropSourceChanged'
                        : load?.failed ? 'smart.cropSourceFailed' : 'smart.cropSourceLoading';
                    cropStatus.textContent = host.label(key);
                    return;
                }
            } else if (!current.node || !current.image || !ready() || applyButton.disabled) return;

            const edit = { ...current, localRepair: state.localRepair, region: rectangle(state),
                targetBytes: compressing ? compressionTarget() : null,
                sourceW: source.naturalWidth, sourceH: source.naturalHeight, owner: host.owner(),
                sourceUrl: current.node.images[current.index]?.url };
            function owns() {
                const now = host.current();
                return stillOpen(state) && host.owner() === edit.owner && now.node === edit.node
                    && now.index === edit.index && now.node?.images?.[now.index]?.url === edit.sourceUrl
                    && now.image?.url === edit.image.url && host.mode() === mode
                    && (compressing ? compressionTarget() === edit.targetBytes
                        : Object.keys(edit.region).every(key => edit.region[key] === state[key]));
            }

            submitting.add(state);
            applyButton.disabled = true;
            if (cropping) setCropStatus(host.label('smart.cropExporting'), '');
            if (compressing) {
                clearCompressFeedback();
                compressionControls();
            }
            let phase = 'export';
            let signal;
            try {
                const output = cropping ? geometry.crop(source, edit.region) : null;
                const blob = compressing ? load.compression.blob : await geometry.png(output.canvas);
                if (!owns()) return;
                phase = 'upload';
                setCropStatus(host.label(compressing ? 'smart.compressSaving' : 'smart.cropSaving'), compressing ? 'loading' : '');
                signal = AbortSignal.timeout(60000);
                const file = await host.upload(blob, host.filename(edit, mode), signal, edit.targetBytes);
                if (!owns()) return;
                if (compressing) {
                    const meta = file.auto_compressed;
                    if (!meta?.uploaded_bytes || meta.uploaded_bytes > edit.targetBytes || !meta.width || !meta.height) {
                        throw new Error(host.label('smart.compressNoResult'));
                    }
                    host.commit(edit, mode, { width: meta.width, height: meta.height }, file);
                } else host.commit(edit, mode, output, file);
            } catch (error) {
                if (!owns()) return;
                if (cropping) {
                    setCropStatus(phase === 'export' ? host.label('smart.cropExportFailed')
                        : signal?.aborted ? host.label('smart.cropSaveTimedOut')
                        : host.label('smart.cropSaveFailed').replace('{reason}', () => error.message || host.label('smart.cropUnknownError')), '');
                } else {
                    const message = signal?.aborted ? host.label('smart.compressTimedOut') : (error.message || host.label('smart.compressNoResult'));
                    compressLastError = message;
                    compressSuggestedMinBytes = parseSuggestedMinimumBytes(message);
                    host.error(message);
                }
            } finally {
                submitting.delete(state);
                if (stillOpen(state)) {
                    applyButton.disabled = false;
                    if (cropping && !owns()) {
                        setCropStatus(host.mode() === 'crop' ? host.label('smart.cropSelectionChanged') : '', '');
                    }
                    compressionControls();
                }
            }
        }

        function outpaintPixels(resolution) {
            if (!ready()) return null;
            const bounds = displaySize();
            const region = geometry.boundExpansion(host.state(), bounds);
            const placement = root.XiaomeiOutpaintGeometry.output(region, bounds,
                { w: source.naturalWidth, h: source.naturalHeight }, resolution);
            const { canvas, context } = geometry.surface(placement.w, placement.h);
            if (!context) throw new Error('无法创建扩图画布');
            context.drawImage(source, placement.x, placement.y, placement.sourceW, placement.sourceH);
            return { canvas, placement };
        }

        return { stop, loadSource, ready, apply, outpaintPixels, displaySize, outpaintSize, outpaintOutputInfo,
            refit, applyZoom, zoomBy, resetZoom, wheel, compressionControls, paint, overflow, resetCrop, fitOutpaint,
            fitOutpaintView, centerOutpaintSource,
            zoom: () => scale };
    }

    root.XiaomeiSmartImageEditor = { create };
})(window);
