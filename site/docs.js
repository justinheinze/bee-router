const $ = selector => document.querySelector(selector);
const menu = $('#menu');
const nav = $('#nav');
document.documentElement.classList.add('js');
function toggleMenu(open) {
  menu.setAttribute('aria-expanded', String(open));
  nav.classList.toggle('open', open);
}
menu.onclick = () => toggleMenu(!nav.classList.contains('open'));
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && nav.classList.contains('open')) {
    toggleMenu(false);
    menu.focus();
  }
});
document.addEventListener('focusin', e => {
  if (!nav.contains(e.target) && e.target !== menu) toggleMenu(false);
});

const active = $('#nav [aria-current]');
if (active.offsetTop + active.offsetHeight > nav.clientHeight) nav.scrollTop = active.offsetTop - 100;
const outline = [...document.querySelectorAll('aside nav a')];
function highlight() {
  const current = outline.filter(a => document.getElementById(a.hash.slice(1)).getBoundingClientRect().top <= 110).pop();
  for (const a of outline) {
    if (a === current) a.setAttribute('aria-current', 'location');
    else a.removeAttribute('aria-current');
  }
}
highlight();
addEventListener('scroll', highlight, { passive: true });

for (const button of document.querySelectorAll('.copy')) {
  button.hidden = false;
  const label = button.querySelector('span');
  let timer;
  button.onclick = async () => {
    const code = button.closest('.snippet').querySelector('code');
    try {
      await navigator.clipboard.writeText(code.textContent);
      label.textContent = 'Copied';
    } catch {
      const range = document.createRange();
      range.selectNodeContents(code);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
      label.textContent = 'Selected';
    }
    clearTimeout(timer);
    timer = setTimeout(() => { label.textContent = 'Copy'; }, 1800);
  };
}

const dialog = $('dialog');
const input = $('dialog input');
const results = $('#search-results');
const search = $('#search');
if (/Mac|iPhone|iPad/.test(navigator.platform)) $('kbd').textContent = '⌘ K';
function find() {
  const terms = input.value.toLowerCase().trim().split(/\s+/);
  const score = item => {
    const title = item.title.toLowerCase();
    const text = (item.page + item.text).toLowerCase();
    let total = 0;
    for (const word of terms) {
      if (title.includes(word)) total += 5;
      else if (text.includes(word)) total++;
      else return 0;
    }
    return total;
  };
  const list = window.docs.map(item => ({ item, score: score(item) }))
    .filter(hit => hit.score).sort((a,b) => b.score - a.score).slice(0, 12);
  results.replaceChildren();
  if (!list.length) results.textContent = 'No matches. Try a different word.';
  for (const { item } of list) {
    const link = document.createElement('a');
    link.href = item.url;
    link.textContent = item.title;
    if (item.page !== item.title) {
      const page = document.createElement('small');
      page.textContent = item.page;
      link.append(page);
    }
    link.onclick = () => dialog.close();
    results.append(link);
  }
  results.scrollTop = 0;
}
search.hidden = false;
search.onclick = () => {
  input.value = '';
  find();
  dialog.showModal();
  input.focus();
};
input.oninput = find;
dialog.addEventListener('keydown', e => {
  if (e.key === 'Enter' && e.target === input) {
    e.preventDefault();
    results.firstElementChild?.click();
  }
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    const next = e.key === 'ArrowDown'
      ? (e.target === input ? results.firstElementChild : e.target.nextElementSibling)
      : (e.target.previousElementSibling || input);
    next?.focus();
  }
});
document.addEventListener('keydown', e => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    if (dialog.open) dialog.close();
    else search.click();
  }
});
