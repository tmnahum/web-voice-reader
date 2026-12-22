// Serialized into the sandboxed archive. Preserve source inline declarations
// exactly when removing the optional Voicesite dark overlay.
export function archiveTheme(document) {
  const originals = new Map();
  let active = false;
  function set(node, property, value) {
    let saved = originals.get(node);
    if (!saved) originals.set(node, saved = new Map());
    if (!saved.has(property)) saved.set(property, [node.style.getPropertyValue(property), node.style.getPropertyPriority(property)]);
    node.style.setProperty(property,value,'important');
  }
  return dark => {
    if (!!dark === active) return;
    active = !!dark;
    if (!active) {
      for (const [node, properties] of originals) for (const [name, [value,priority]] of properties) {
        if (value) node.style.setProperty(name,value,priority);
        else node.style.removeProperty(name);
      }
      originals.clear();
      return;
    }
    set(document.documentElement,'color-scheme','dark');
    set(document.documentElement,'background-color','#181c19');
    // Read first, then write: interleaving computed-style reads with thousands
    // of mutations forces a full style recalculation for every element.
    const nodes = [...document.querySelectorAll('body, body *:not(img):not(video):not(canvas):not(svg):not(svg *)')];
    const backgrounds = nodes.map(node => document.defaultView.getComputedStyle(node).backgroundColor);
    for (const [index,node] of nodes.entries()) {
      const background = backgrounds[index];
      // Transparent wrappers must stay transparent, especially over images.
      if (node === document.body || !['transparent','rgba(0, 0, 0, 0)'].includes(background)) {
        set(node,'background-color',node.matches('input,textarea,select,button,pre,code') ? '#262d27' : '#181c19');
      }
      const color = node.closest('a') ? '#b9d891' : '#e0e5dc';
      set(node,'color',color);
      // A fixed fill in WebKit overrides the dark ink on highlighted words.
      set(node,'-webkit-text-fill-color','currentColor');
      set(node,'border-color','#485146');
      set(node,'box-shadow','none');
      set(node,'text-shadow','none');
    }
  };
}
