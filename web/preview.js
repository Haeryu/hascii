import {raster} from './mosaic-view.js';

const $ = id => document.getElementById(id);
const viewport = $('viewport'), layer = $('layer'), detail = $('detail');
const clamp = (v, min, max) => Math.max(min, Math.min(max, v));

// Zoom is relative to Fit, which may already enlarge small grids.
export function preview() {
  let build, width = 1, height = 1, ratio = 1, x = 0, y = 0;
  let fitted = 0, lastWidth = 0, pending = 0, drag, placement;

  function texture() {
    pending = 0;
    if (!build?.tiles || layer.classList.contains('show-source')) return;
    const scale = fitted * ratio / width;
    if (scale <= $('picture').width / width) return;
    const left = Math.max(0, Math.floor(-x / scale));
    const top = Math.max(0, Math.floor(-y / scale));
    const w = Math.min(width - left, Math.ceil(viewport.clientWidth / scale) + 1);
    const h = Math.min(height - top, Math.ceil(viewport.clientHeight / scale) + 1);
    if (w <= 0 || h <= 0 || w * h > 4096 ** 2 || Math.max(w, h) > 16384) return;
    // The full mosaic may exceed the canvas size limit.
    if (detail.width !== w) detail.width = w;
    if (detail.height !== h) detail.height = h;
    detail.getContext('2d').putImageData(raster(build, left, top, w, h), 0, 0);
    Object.assign(detail.style, {left: x + left * scale + 'px', top: y + top * scale + 'px',
      width: w * scale + 'px', height: h * scale + 'px'});
    detail.hidden = false;
    $('picture').style.visibility = 'hidden';
  }

  function paint() {
    const w = fitted * ratio, h = w * height / width;
    const position = (p, room) => room >= 0 ? room / 2 : clamp(p, room, 0);
    x = position(x, viewport.clientWidth - w);
    y = position(y, viewport.clientHeight - h);
    Object.assign(layer.style, {width: w + 'px', height: h + 'px', left: x + 'px', top: y + 'px'});
    viewport.classList.toggle('zoomed', ratio > 1);
    $('fit').textContent = ratio === 1 ? 'Fit' : Math.round(ratio * 100) + '%';
    $('minus').disabled = ratio <= 0.1;
    $('plus').disabled = ratio >= 128;
    detail.hidden = true;
    $('picture').style.visibility = '';
    if (build?.tiles && !pending) pending = requestAnimationFrame(texture);
  }

  function layout(reset = false) {
    const cw = viewport.clientWidth;
    if (!cw) return;
    const cap = Math.max(180, window.innerHeight * 0.74);
    const base = Math.min(cw, cap * width / height);
    const ch = Math.max(1, Math.round(base * height / width));
    const fx = layer.clientWidth ? (lastWidth / 2 - x) / layer.clientWidth : 0.5;
    const fy = layer.clientHeight ? (viewport.clientHeight / 2 - y) / layer.clientHeight : 0.5;
    if (reset) ratio = 1;
    viewport.style.height = ch + 'px';
    lastWidth = cw;
    fitted = base;
    x = cw / 2 - fx * base * ratio;
    y = ch / 2 - fy * base * ratio * height / width;
    paint();
  }

  function zoom(next, cx = viewport.clientWidth / 2, cy = viewport.clientHeight / 2) {
    next = clamp(next, 0.1, 128);
    if (Math.abs(next - 1) < 0.0001) next = 1;
    x = cx - (cx - x) * next / ratio;
    y = cy - (cy - y) * next / ratio;
    ratio = next;
    paint();
  }

  $('minus').onclick = () => zoom(ratio / 1.5);
  $('plus').onclick = () => zoom(ratio * 1.5);
  $('fit').onclick = () => zoom(1);
  viewport.ondblclick = e => zoom(ratio !== 1 ? 1 : 2, e.clientX - viewport.getBoundingClientRect().left,
      e.clientY - viewport.getBoundingClientRect().top);
  viewport.addEventListener('wheel', e => {
    if (!$('wheel').checked || e.ctrlKey || !e.deltaY) return;
    e.preventDefault();
    const r = viewport.getBoundingClientRect();
    const dy = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? r.height : 1);
    zoom(ratio * Math.exp(-clamp(dy, -500, 500) * 0.002), e.clientX - r.left, e.clientY - r.top);
  }, {passive: false});
  function imagePoint(e){
    const box=layer.getBoundingClientRect();
    return [clamp((e.clientX-box.left)/box.width,0,1),clamp((e.clientY-box.top)/box.height,0,1)];
  }
  function startPlacement(){
    drag.timer=null;
    drag.edit=placement(drag.point);
    viewport.classList.toggle('aiming',!!drag.edit);
  }
  function finishDrag(e){
    if(!drag||(e&&e.pointerId!==drag.id))return;
    const commit=e?.type==='pointerup';
    clearTimeout(drag.timer);
    if(drag.timer&&commit)startPlacement(); // A tap while zoomed.
    const {id,edit}=drag;
    drag=null;
    viewport.classList.remove('dragging','aiming');
    if(viewport.hasPointerCapture(id))viewport.releasePointerCapture(id);
    edit?.finish(commit?imagePoint(e):null);
  }
  viewport.onpointerdown = e => {
    if (!e.isPrimary || e.button !== 0 || drag) return;
    const place=placement&&layer.contains(e.target);
    if(!place&&ratio<=1)return;
    e.preventDefault();
    viewport.focus({preventScroll:true});
    viewport.setPointerCapture(e.pointerId);
    drag = {id:e.pointerId, dx:e.clientX - x, dy:e.clientY - y};
    if(place){
      drag.point=imagePoint(e);
      // At high zoom, a quick drag pans and a stationary hold starts aiming.
      if(ratio>1)drag.timer=setTimeout(startPlacement,240);
      else startPlacement();
    }else viewport.classList.add('dragging');
    viewport.removeAttribute('title');
  };
  viewport.onpointermove = e => {
    if (drag?.id === e.pointerId) {
      if(drag.edit)return drag.edit.move(imagePoint(e));
      if(drag.timer){
        if(Math.hypot(e.clientX-drag.dx-x,e.clientY-drag.dy-y)<=4)return;
        clearTimeout(drag.timer);
        drag.timer=null;
        viewport.classList.add('dragging');
      }
      if(ratio<=1)return;
      x = e.clientX - drag.dx;
      y = e.clientY - drag.dy;
      paint();
    } else if (build && !layer.classList.contains('show-source')) {
      const r = layer.getBoundingClientRect();
      const col = Math.floor((e.clientX-r.left)*build.columns/r.width);
      const row = Math.floor((e.clientY-r.top)*build.rows/r.height);
      if (col < 0 || row < 0 || col >= build.columns || row >= build.rows) return viewport.removeAttribute('title');
      const block = build.palette[build.indices[row*build.columns+col]];
      const name = block ? block.name.slice(10) + (block.properties ? ' ['+block.properties+']' : '') : 'Air';
      viewport.title = (col+1)+', '+(row+1)+' · '+name;
    }
  };
  viewport.onpointerup=viewport.onpointercancel=viewport.onlostpointercapture=finishDrag;
  viewport.oncontextmenu=e=>{if(placement&&e.pointerType!=='mouse')e.preventDefault()};
  window.addEventListener('blur',()=>finishDrag());
  viewport.onkeydown = e => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === '+' || e.key === '=') zoom(ratio * 1.5);
    else if (e.key === '-') zoom(ratio / 1.5);
    else if (e.key === '0') zoom(1);
    else if (ratio > 1 && e.key.startsWith('Arrow')) {
      x += (Number(e.key === 'ArrowLeft') - Number(e.key === 'ArrowRight')) * 48;
      y += (Number(e.key === 'ArrowUp') - Number(e.key === 'ArrowDown')) * 48;
      paint();
    } else return;
    e.preventDefault();
  };
  new ResizeObserver(() => { if (viewport.clientWidth !== lastWidth) layout(); }).observe(viewport);
  window.addEventListener('resize', () => layout());

  return {
    setPlacement(start){
      finishDrag();
      placement=start;
    },
    cancelPlacement(){if(drag?.edit||drag?.timer)finishDrag()},
    update(w, h, mosaic, reset) {
      width = w;
      height = h;
      build = mosaic;
      viewport.removeAttribute('title');
      layout(reset);
    },
    original(on) {
      $('source').hidden = !on;
      layer.classList.toggle('show-source', on);
      viewport.removeAttribute('title');
      paint();
    }
  };
}
