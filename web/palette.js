import {alphabets} from './characters.js';

export function palettePicker(menu, request) {
  const panel = menu.querySelector('.palette');
  const summary = menu.querySelector('summary');
  const title = summary.textContent;
  const chars = menu.id === 'characters';
  if (chars) {
    for (const [index, [id, name]] of alphabets.entries()) {
      const label = document.createElement('label');
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.value = id;
      input.defaultChecked = index < 7;
      if (id === 'hangul') panel.append(document.createElement('hr'));
      label.append(input, name);
      panel.append(label);
    }
  }
  const list = document.createElement('div');
  list.hidden = true;
  list.className = 'entries';
  list.id = menu.id + '-entries';
  const search = document.createElement('input');
  search.type = 'search';
  search.placeholder = chars ? 'Search characters or U+…' : 'Search blocks';
  search.hidden = true;
  search.oninput = () => populate(0);
  panel.append(search, list);
  const groups = [...panel.querySelectorAll('input[type=checkbox]')].map(input => {
    const label = input.parentElement;
    const row = document.createElement('span');
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.title = chars ? 'Choose characters' : 'Choose blocks';
    toggle.hidden = true;
    toggle.setAttribute('aria-controls', list.id);
    toggle.setAttribute('aria-label', label.textContent + ' options');
    label.replaceWith(row);
    row.append(label, toggle);
    return {input, toggle, items: []};
  });
  const excluded = new Set();
  let expanded;

  function refresh() {
    let total = 0, enabled = 0;
    for (const {input, toggle, items} of groups) {
      const active = input.checked ? items.filter(id => !excluded.has(id)).length : 0;
      total += items.length;
      enabled += active;
      input.indeterminate = active > 0 && active < items.length;
      toggle.textContent = input.indeterminate ? active + '/' + items.length : items.length;
      toggle.hidden = !items.length;
    }
    summary.textContent = total ? title + ' ' + enabled + (chars ? '' : '/' + total) : title;
    summary.title = total ? enabled + ' / ' + total : '';
  }

  // A CJK font can have tens of thousands of glyphs.
  function populate(start) {
    const group = expanded;
    if (!group) return;
    if (start === 0) list.replaceChildren();
    const query = search.value.trim().toLowerCase();
    let visible = 0;
    for (let i = start; i < group.items.length; i++) {
      const id = group.items[i];
      const name = chars ? id : id.slice(10);
      const code = chars ? 'U+' + name.codePointAt(0).toString(16).toUpperCase().padStart(4, '0') : '';
      if (query && !name.toLowerCase().includes(query) && !code.toLowerCase().includes(query)) continue;
      if (visible++ === 128) {
        const more = document.createElement('button');
        more.type = 'button';
        more.textContent = 'More…';
        more.onclick = () => {
          more.remove();
          populate(i)
        };
        list.append(more);
        break;
      }
      const option = document.createElement('input');
      option.type = 'checkbox';
      option.checked = group.input.checked && !excluded.has(id);
      option.onchange = () => {
        if (!group.input.checked)
          for (const key of group.items) excluded.add(key);
        if (option.checked)
          excluded.delete(id);
        else
          excluded.add(id);
        group.input.checked = group.items.some(key => !excluded.has(key));
        refresh();
        request();
      };
      const label = document.createElement('label');
      label.title = code;
      label.append(option, name);
      list.append(label);
    }
  }

  function expand(group) {
    expanded = group;
    list.replaceChildren();
    search.value = '';
    list.hidden = !group;
    search.hidden = !group || group.items.length < 30;
    for (const item of groups) item.toggle.setAttribute('aria-expanded', String(item === group));
    if (!group) return;
    populate(0);
    list.scrollTop = 0;
    list.scrollIntoView({block: 'nearest'});
  }

  for (const group of groups) {
    group.toggle.onclick = () => expand(group === expanded ? null : group);
    group.input.onchange = () => {
      for (const name of group.items) excluded.delete(name);
      if (expanded === group) populate(0);
      refresh();
      request();
    };
  }
  function preset(pick) {
    for (const {input} of groups)
      input.checked = pick === 'all' || (pick === 'default' && input.defaultChecked);
    excluded.clear();
    expand(null);
    refresh();
  }
  panel.onclick = e => {
    if (e.target.dataset.pick) {
      preset(e.target.dataset.pick);
      request();
    }
  };
  document.addEventListener('click', e => {
    if (!e.composedPath().includes(menu)) menu.open = false;
  });

  function load(available,keep=false) {
    if(!keep)excluded.clear();
    expand(null);
    for (const {input, items} of groups) {
      items.length = 0;
      for (const [name, key] of available)
        if (key === input.value) items.push(name);
      items.sort();
      input.disabled = !!available.length && !items.length;
      input.parentElement.parentElement.hidden =
          !!chars && input.disabled && !['hangul', 'han', 'kana'].includes(input.value);
      if (chars)
        input.parentElement.title = input.disabled ? 'Choose a font which contains these characters.' : '';
    }
    refresh();
  }
  function selected() {
    return groups.filter(g => g.input.checked && !g.input.disabled).map(g => g.input.value);
  }
  return {selected, load, excluded, preset};
}
