/* 工具栏取色器。拖动时只更新预览，松手后再筛选镜头。 */
function createSceneColorPicker(onPick, onClear) {
  const menu = document.getElementById('color-menu');
  const plane = document.getElementById('color-plane');
  const hue = document.getElementById('color-hue');
  const field = document.getElementById('scene-color');
  const presets = document.getElementById('color-presets');
  let saturation = 1, brightness = 1, color;

  function render() {
    const h = Number(hue.value) / 60;
    const rgb = [5, 3, 1].map(offset => {
      const k = (offset + h) % 6;
      return Math.round(255 * brightness * (1 - saturation * Math.max(0, Math.min(k, 4 - k, 1))));
    });
    color = '#' + rgb.map(v => v.toString(16).padStart(2, '0')).join('').toUpperCase();
    field.value = color;
    field.setCustomValidity('');
    menu.style.setProperty('--picked-color', color);
    plane.style.setProperty('--hue-color', 'hsl(' + hue.value + ' 100% 50%)');
    plane.style.setProperty('--sat', saturation * 100 + '%');
    plane.style.setProperty('--shade', (1 - brightness) * 100 + '%');
    for (const btn of presets.querySelectorAll('[data-color]')) {
      btn.setAttribute('aria-pressed', String(btn.dataset.color === color));
    }
  }

  function setColor(value) {
    const [r, g, b] = value.slice(1).match(/../g).map(v => parseInt(v, 16) / 255);
    const max = Math.max(r, g, b), delta = max - Math.min(r, g, b);
    if (delta) {
      const sector = max === r ? (g - b) / delta : max === g ? 2 + (b - r) / delta : 4 + (r - g) / delta;
      hue.value = ((sector + 6) % 6) * 60;
    }
    saturation = max ? delta / max : 0;
    brightness = max;
    render();
  }

  for (const value of ['#555555', '#191919', '#D7D7D7', '#909090', '#8B7055', '#CF7AA0',
    '#D52C32', '#DD9148', '#E0B944', '#44AA85', '#49A8AE', '#386AC3', '#7447AE']) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.dataset.color = btn.title = value;
    btn.setAttribute('aria-label', value);
    btn.style.setProperty('--swatch', value);
    btn.onclick = () => { setColor(value); onPick(color); };
    presets.append(btn);
  }
  document.getElementById('color-clear').onclick = () => {
    render();
    onClear();
  };

  const clamp = n => Math.max(0, Math.min(1, n));
  function sample(event) {
    const rect = plane.getBoundingClientRect();
    saturation = clamp((event.clientX - rect.left) / rect.width);
    brightness = 1 - clamp((event.clientY - rect.top) / rect.height);
    render();
  }
  plane.onpointerdown = event => {
    if (event.button !== 0 || !event.isPrimary) return;
    plane.setPointerCapture(event.pointerId);
    sample(event);
  };
  plane.onpointermove = event => { if (plane.hasPointerCapture(event.pointerId)) sample(event); };
  plane.onpointerup = event => {
    if (!plane.hasPointerCapture(event.pointerId)) return;
    sample(event);
    plane.releasePointerCapture(event.pointerId);
    onPick(color);
  };
  plane.onkeydown = event => {
    const step = event.shiftKey ? 0.1 : 0.01;
    switch (event.key) {
      case 'ArrowLeft': saturation = clamp(saturation - step); break;
      case 'ArrowRight': saturation = clamp(saturation + step); break;
      case 'ArrowDown': brightness = clamp(brightness - step); break;
      case 'ArrowUp': brightness = clamp(brightness + step); break;
      default: return;
    }
    event.preventDefault();
    event.stopPropagation();
    render();
    onPick(color);
  };
  hue.oninput = render;
  hue.onchange = () => onPick(color);

  function commitHex() {
    const digits = field.value.trim().replace(/^#/, '');
    if (!/^(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(digits)) {
      field.setCustomValidity('请输入 3 位或 6 位十六进制色值');
      field.reportValidity();
      return;
    }
    setColor('#' + (digits.length === 3 ? [...digits].map(c => c + c).join('') : digits));
    onPick(color);
  }
  field.onchange = commitHex;
  field.oninput = () => field.setCustomValidity('');
  field.onkeydown = event => {
    if (event.key === 'Enter') {
      event.preventDefault();
      event.stopPropagation();
      commitHex();
    } else if (event.key === 'Escape') render();
  };
  hue.value = 0;
  setColor(field.value);
  return { setColor };
}
