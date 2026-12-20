// Writes the commands and menus of every language into package.json. Run it after a change of a command, a menu or a title:
//   npm run menus
// VS Code takes titles only from package.json, so each command is there once for each language, and the setting chooses.
const fs = require('fs');
const path = require('path');

const SETTING = 'config.dbConnect.language';
const own = (id) => /^dbConnect\.\w+\.\w+$/.test(id);
const and = (when, also) => (when ? `${when.includes('||') ? `(${when})` : when} && ${also}` : also);

function menus(manifest, languages) {
  const c = manifest.contributes;
  const ids = Object.keys(languages);
  const english = ids.map((l) => `${SETTING} != '${l}'`).join(' && ');
  // first back to what was written by hand
  const plain = (when) => {
    if (when === english) return undefined;
    if (!when?.endsWith(` && ${english}`)) return when;
    const w = when.slice(0, -(english.length + 4));
    return w.startsWith('(') && w.endsWith(')') && w.includes('||') ? w.slice(1, -1) : w;
  };
  const commands = c.commands.filter((x) => !own(x.command));
  // a title with "/" already holds every language
  const titled = new Map(commands.filter((x) => !x.title.includes(' / ')).map((x) => [x.command, x]));
  c.commands = [...commands, ...ids.flatMap((l) => [...titled.values()].map((x) => {
    const title = languages[l][x.title];
    if (!title) throw new Error(`i18n/${l}.json has no text for the command "${x.title}".`);
    return { ...x, command: `${x.command}.${l}`, title };
  }))];
  for (const [menu, list] of Object.entries(c.menus)) {
    const base = list.filter((x) => !own(x.command)).map((x) => {
      const { when, ...rest } = x;
      const w = plain(when);
      return { command: rest.command, ...(w === undefined ? {} : { when: w }), ...(rest.group ? { group: rest.group } : {}) };
    });
    // a command without an entry is always in the palette
    if (menu === 'commandPalette') for (const id of titled.keys()) if (!base.some((x) => x.command === id)) base.push({ command: id });
    c.menus[menu] = base.flatMap((x) => {
      if (!titled.has(x.command)) return [x];
      const one = (command, also) => ({ command, when: x.when === 'false' ? 'false' : and(x.when, also), ...(x.group ? { group: x.group } : {}) });
      return [one(x.command, english), ...ids.map((l) => one(`${x.command}.${l}`, `${SETTING} == '${l}'`))];
    });
  }
  return manifest;
}

const read = () => Object.fromEntries(fs.readdirSync(__dirname).filter((f) => f.endsWith('.json')).map((f) => [f.slice(0, -5), JSON.parse(fs.readFileSync(path.join(__dirname, f), 'utf8'))]));
module.exports = { menus, read };
if (require.main === module) {
  const file = path.join(__dirname, '..', 'package.json');
  fs.writeFileSync(file, JSON.stringify(menus(JSON.parse(fs.readFileSync(file, 'utf8')), read()), null, 2) + '\n');
}
