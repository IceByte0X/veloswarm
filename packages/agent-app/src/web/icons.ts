const SVG_NS = 'http://www.w3.org/2000/svg';

export type IconName =
  | 'logo'
  | 'chat'
  | 'workspace'
  | 'bot'
  | 'gateway'
  | 'workflow'
  | 'diff'
  | 'history'
  | 'plus'
  | 'trash'
  | 'copy'
  | 'check'
  | 'send'
  | 'stop'
  | 'chevronDown'
  | 'chevronLeft'
  | 'chevronRight'
  | 'maximize'
  | 'presentation'
  | 'table'
  | 'globe'
  | 'image'
  | 'close'
  | 'refresh'
  | 'sun'
  | 'moon'
  | 'monitor'
  | 'play'
  | 'rollback'
  | 'spark'
  | 'layers'
  | 'target'
  | 'plan'
  | 'shield'
  | 'plug'
  | 'arrowDown'
  | 'arrowUp'
  | 'alert'
  | 'folder'
  | 'edit'
  | 'sync'
  | 'brain'
  | 'settings'
  | 'mic'
  | 'pin'
  | 'search'
  | 'radar'
  | 'fileText'
  | 'sidebar'
  | 'palette'
  | 'download'
  | 'externalLink'
  | 'database'
  | 'key'
  | 'eye'
  | 'zap'
  | 'lock'
  | 'sliders'
  | 'listPlus'
  | 'slash'
  | 'atSign'
  | 'terminal'
  | 'activity'
  | 'helpCircle'
  | 'waves'
  | 'smartphone'
  | 'radio';

interface SvgShapeSpec {
  tag: 'path' | 'circle' | 'rect' | 'line' | 'polyline' | 'polygon';
  attrs: Record<string, string>;
}

const ICON_SHAPES: Record<IconName, SvgShapeSpec[]> = {
  logo: [
    { tag: 'path', attrs: { d: 'M7 14.5l2.6-4.5' } },
    { tag: 'path', attrs: { d: 'M10.8 14.5l2.6-4.5' } },
    { tag: 'path', attrs: { d: 'M14.4 16.5l2.6-4.5' } },
    { tag: 'circle', attrs: { cx: '16.8', cy: '7.6', r: '1.25' } },
    { tag: 'circle', attrs: { cx: '6.8', cy: '8.8', r: '1.05' } },
    { tag: 'circle', attrs: { cx: '11.4', cy: '18.6', r: '1.05' } },
  ],
  chat: [
    { tag: 'path', attrs: { d: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z' } },
  ],
  workspace: [
    { tag: 'path', attrs: { d: 'M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z' } },
  ],
  bot: [
    { tag: 'rect', attrs: { x: '4', y: '7', width: '16', height: '12', rx: '3' } },
    { tag: 'path', attrs: { d: 'M12 3v4M9 12h.01M15 12h.01M9 16h6' } },
  ],
  gateway: [
    { tag: 'path', attrs: { d: 'M5 12.55a11 11 0 0 1 14.08 0' } },
    { tag: 'path', attrs: { d: 'M8.53 16.11a6 6 0 0 1 6.95 0' } },
    { tag: 'circle', attrs: { cx: '12', cy: '20', r: '1' } },
  ],
  workflow: [
    { tag: 'rect', attrs: { x: '3', y: '4', width: '6', height: '6', rx: '1.5' } },
    { tag: 'rect', attrs: { x: '15', y: '14', width: '6', height: '6', rx: '1.5' } },
    { tag: 'path', attrs: { d: 'M9 7h4a2 2 0 0 1 2 2v5M6 10v4a2 2 0 0 0 2 2h7' } },
  ],
  diff: [
    { tag: 'path', attrs: { d: 'M12 3v18M4 9h6M7 6v6M14 15h6' } },
  ],
  history: [
    { tag: 'path', attrs: { d: 'M3 12a9 9 0 1 0 3-6.7L3 8' } },
    { tag: 'polyline', attrs: { points: '3 3 3 8 8 8' } },
    { tag: 'polyline', attrs: { points: '12 7 12 12 15 14' } },
  ],
  plus: [
    { tag: 'path', attrs: { d: 'M12 5v14M5 12h14' } },
  ],
  trash: [
    { tag: 'polyline', attrs: { points: '3 6 5 6 21 6' } },
    { tag: 'path', attrs: { d: 'M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2' } },
    { tag: 'path', attrs: { d: 'M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6' } },
  ],
  copy: [
    { tag: 'rect', attrs: { x: '9', y: '9', width: '12', height: '12', rx: '2' } },
    { tag: 'path', attrs: { d: 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1' } },
  ],
  check: [
    { tag: 'polyline', attrs: { points: '20 6 9 17 4 12' } },
  ],
  send: [
    { tag: 'line', attrs: { x1: '22', y1: '2', x2: '11', y2: '13' } },
    { tag: 'polygon', attrs: { points: '22 2 15 22 11 13 2 9 22 2' } },
  ],
  stop: [
    { tag: 'rect', attrs: { x: '6', y: '6', width: '12', height: '12', rx: '2' } },
  ],
  chevronDown: [
    { tag: 'polyline', attrs: { points: '6 9 12 15 18 9' } },
  ],
  chevronLeft: [
    { tag: 'polyline', attrs: { points: '15 18 9 12 15 6' } },
  ],
  chevronRight: [
    { tag: 'polyline', attrs: { points: '9 18 15 12 9 6' } },
  ],
  maximize: [
    { tag: 'polyline', attrs: { points: '15 3 21 3 21 9' } },
    { tag: 'polyline', attrs: { points: '9 21 3 21 3 15' } },
    { tag: 'line', attrs: { x1: '21', y1: '3', x2: '14', y2: '10' } },
    { tag: 'line', attrs: { x1: '3', y1: '21', x2: '10', y2: '14' } },
  ],
  presentation: [
    { tag: 'rect', attrs: { x: '2', y: '3', width: '20', height: '14', rx: '2' } },
    { tag: 'line', attrs: { x1: '8', y1: '21', x2: '16', y2: '21' } },
    { tag: 'line', attrs: { x1: '12', y1: '17', x2: '12', y2: '21' } },
    { tag: 'path', attrs: { d: 'M7 12l3-3 2.5 2.5L17 7' } },
  ],
  table: [
    { tag: 'rect', attrs: { x: '3', y: '4', width: '18', height: '16', rx: '2' } },
    { tag: 'line', attrs: { x1: '3', y1: '10', x2: '21', y2: '10' } },
    { tag: 'line', attrs: { x1: '3', y1: '15', x2: '21', y2: '15' } },
    { tag: 'line', attrs: { x1: '9', y1: '4', x2: '9', y2: '20' } },
  ],
  globe: [
    { tag: 'circle', attrs: { cx: '12', cy: '12', r: '9' } },
    { tag: 'line', attrs: { x1: '3', y1: '12', x2: '21', y2: '12' } },
    { tag: 'path', attrs: { d: 'M12 3a14 14 0 0 1 3.6 9 14 14 0 0 1-3.6 9 14 14 0 0 1-3.6-9A14 14 0 0 1 12 3z' } },
  ],
  image: [
    { tag: 'rect', attrs: { x: '3', y: '3', width: '18', height: '18', rx: '2' } },
    { tag: 'circle', attrs: { cx: '8.5', cy: '8.5', r: '1.5' } },
    { tag: 'polyline', attrs: { points: '21 15 16 10 5 21' } },
  ],
  close: [
    { tag: 'line', attrs: { x1: '18', y1: '6', x2: '6', y2: '18' } },
    { tag: 'line', attrs: { x1: '6', y1: '6', x2: '18', y2: '18' } },
  ],
  refresh: [
    { tag: 'polyline', attrs: { points: '23 4 23 10 17 10' } },
    { tag: 'polyline', attrs: { points: '1 20 1 14 7 14' } },
    { tag: 'path', attrs: { d: 'M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15' } },
  ],
  sun: [
    { tag: 'circle', attrs: { cx: '12', cy: '12', r: '4' } },
    { tag: 'path', attrs: { d: 'M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41' } },
  ],
  moon: [
    { tag: 'path', attrs: { d: 'M21 12.79A9 9 0 1 1 11.21 3a7 7 0 0 0 9.79 9.79z' } },
  ],
  monitor: [
    { tag: 'rect', attrs: { x: '2', y: '3', width: '20', height: '14', rx: '2' } },
    { tag: 'line', attrs: { x1: '8', y1: '21', x2: '16', y2: '21' } },
    { tag: 'line', attrs: { x1: '12', y1: '17', x2: '12', y2: '21' } },
  ],
  play: [
    { tag: 'polygon', attrs: { points: '6 4 20 12 6 20 6 4' } },
  ],
  rollback: [
    { tag: 'polyline', attrs: { points: '9 14 4 9 9 4' } },
    { tag: 'path', attrs: { d: 'M20 20v-7a4 4 0 0 0-4-4H4' } },
  ],
  spark: [
    { tag: 'path', attrs: { d: 'M12 3l2.2 6.2L20 12l-5.8 2.8L12 21l-2.2-6.2L4 12l5.8-2.8z' } },
  ],
  layers: [
    { tag: 'polygon', attrs: { points: '12 2 2 7 12 12 22 7 12 2' } },
    { tag: 'polyline', attrs: { points: '2 12 12 17 22 12' } },
    { tag: 'polyline', attrs: { points: '2 17 12 22 22 17' } },
  ],
  target: [
    { tag: 'circle', attrs: { cx: '12', cy: '12', r: '9' } },
    { tag: 'circle', attrs: { cx: '12', cy: '12', r: '5' } },
    { tag: 'circle', attrs: { cx: '12', cy: '12', r: '1.5' } },
  ],
  plan: [
    { tag: 'rect', attrs: { x: '4', y: '3', width: '16', height: '18', rx: '2' } },
    { tag: 'path', attrs: { d: 'M8 8h8M8 12h8M8 16h5' } },
  ],
  shield: [
    { tag: 'path', attrs: { d: 'M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z' } },
  ],
  plug: [
    { tag: 'path', attrs: { d: 'M12 22v-5M9 8V2M15 8V2M6 8h12v4a6 6 0 0 1-12 0V8z' } },
  ],
  arrowDown: [
    { tag: 'line', attrs: { x1: '12', y1: '5', x2: '12', y2: '19' } },
    { tag: 'polyline', attrs: { points: '19 12 12 19 5 12' } },
  ],
  arrowUp: [
    { tag: 'line', attrs: { x1: '12', y1: '19', x2: '12', y2: '5' } },
    { tag: 'polyline', attrs: { points: '5 12 12 5 19 12' } },
  ],
  alert: [
    { tag: 'circle', attrs: { cx: '12', cy: '12', r: '9' } },
    { tag: 'line', attrs: { x1: '12', y1: '8', x2: '12', y2: '12' } },
    { tag: 'circle', attrs: { cx: '12', cy: '16', r: '0.8' } },
  ],
  folder: [
    { tag: 'path', attrs: { d: 'M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z' } },
  ],
  edit: [
    { tag: 'path', attrs: { d: 'M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7' } },
    { tag: 'path', attrs: { d: 'M18.5 2.5a2.12 2.12 0 0 1 3 3L12 15l-4 1 1-4z' } },
  ],
  sync: [
    { tag: 'path', attrs: { d: 'M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8' } },
    { tag: 'path', attrs: { d: 'M3 3v5h5' } },
    { tag: 'path', attrs: { d: 'M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16' } },
    { tag: 'path', attrs: { d: 'M16 16h5v5' } },
  ],
  brain: [
    { tag: 'path', attrs: { d: 'M9.5 4a3.5 3.5 0 0 0-3.5 3.5c0 .4.07.78.2 1.13A3 3 0 0 0 4 11.5a3 3 0 0 0 1.4 2.54A3.5 3.5 0 0 0 8.5 19H11V4H9.5z' } },
    { tag: 'path', attrs: { d: 'M14.5 4a3.5 3.5 0 0 1 3.5 3.5c0 .4-.07.78-.2 1.13A3 3 0 0 1 20 11.5a3 3 0 0 1-1.4 2.54A3.5 3.5 0 0 1 15.5 19H13V4h1.5z' } },
  ],
  settings: [
    { tag: 'circle', attrs: { cx: '12', cy: '12', r: '3' } },
    { tag: 'path', attrs: { d: 'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z' } },
  ],
  mic: [
    { tag: 'rect', attrs: { x: '9', y: '2', width: '6', height: '12', rx: '3' } },
    { tag: 'path', attrs: { d: 'M5 10a7 7 0 0 0 14 0M12 19v3M8 22h8' } },
  ],
  pin: [
    { tag: 'path', attrs: { d: 'M12 17v5M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V17h14v-1.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6h1a2 2 0 0 0 0-4H8a2 2 0 0 0 0 4h1z' } },
  ],
  search: [
    { tag: 'circle', attrs: { cx: '11', cy: '11', r: '7' } },
    { tag: 'line', attrs: { x1: '21', y1: '21', x2: '16.65', y2: '16.65' } },
  ],
  radar: [
    { tag: 'circle', attrs: { cx: '12', cy: '12', r: '9' } },
    { tag: 'circle', attrs: { cx: '12', cy: '12', r: '5' } },
    { tag: 'path', attrs: { d: 'M12 12l5.5-5.5' } },
  ],
  fileText: [
    { tag: 'path', attrs: { d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z' } },
    { tag: 'polyline', attrs: { points: '14 2 14 8 20 8' } },
    { tag: 'line', attrs: { x1: '8', y1: '13', x2: '16', y2: '13' } },
    { tag: 'line', attrs: { x1: '8', y1: '17', x2: '13', y2: '17' } },
  ],
  sidebar: [
    { tag: 'rect', attrs: { x: '3', y: '3', width: '18', height: '18', rx: '3' } },
    { tag: 'line', attrs: { x1: '9', y1: '3', x2: '9', y2: '21' } },
  ],
  palette: [
    { tag: 'circle', attrs: { cx: '12', cy: '12', r: '9' } },
    { tag: 'circle', attrs: { cx: '9', cy: '9.5', r: '1.2' } },
    { tag: 'circle', attrs: { cx: '14.5', cy: '8.5', r: '1.2' } },
    { tag: 'circle', attrs: { cx: '16', cy: '13', r: '1.2' } },
    { tag: 'circle', attrs: { cx: '10', cy: '15', r: '1.2' } },
  ],
  download: [
    { tag: 'path', attrs: { d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4' } },
    { tag: 'polyline', attrs: { points: '7 10 12 15 17 10' } },
    { tag: 'line', attrs: { x1: '12', y1: '15', x2: '12', y2: '3' } },
  ],
  externalLink: [
    { tag: 'path', attrs: { d: 'M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6' } },
    { tag: 'polyline', attrs: { points: '15 3 21 3 21 9' } },
    { tag: 'line', attrs: { x1: '10', y1: '14', x2: '21', y2: '3' } },
  ],
  database: [
    { tag: 'path', attrs: { d: 'M4 6c0 1.66 3.58 3 8 3s8-1.34 8-3-3.58-3-8-3-8 1.34-8 3z' } },
    { tag: 'path', attrs: { d: 'M4 6v6c0 1.66 3.58 3 8 3s8-1.34 8-3V6' } },
    { tag: 'path', attrs: { d: 'M4 12v6c0 1.66 3.58 3 8 3s8-1.34 8-3v-6' } },
  ],
  key: [
    { tag: 'circle', attrs: { cx: '8', cy: '8', r: '5' } },
    { tag: 'path', attrs: { d: 'M11.5 11.5L20 20' } },
    { tag: 'path', attrs: { d: 'M17 17l2-2M14.5 14.5L17 17' } },
  ],
  eye: [
    { tag: 'path', attrs: { d: 'M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z' } },
    { tag: 'circle', attrs: { cx: '12', cy: '12', r: '3' } },
  ],
  zap: [
    { tag: 'polygon', attrs: { points: '13 2 3 14 12 14 11 22 21 10 12 10 13 2' } },
  ],
  lock: [
    { tag: 'rect', attrs: { x: '5', y: '11', width: '14', height: '10', rx: '2' } },
    { tag: 'path', attrs: { d: 'M8 11V7a4 4 0 0 1 8 0v4' } },
  ],
  sliders: [
    { tag: 'line', attrs: { x1: '4', y1: '21', x2: '4', y2: '14' } },
    { tag: 'line', attrs: { x1: '4', y1: '10', x2: '4', y2: '3' } },
    { tag: 'line', attrs: { x1: '12', y1: '21', x2: '12', y2: '12' } },
    { tag: 'line', attrs: { x1: '12', y1: '8', x2: '12', y2: '3' } },
    { tag: 'line', attrs: { x1: '20', y1: '21', x2: '20', y2: '16' } },
    { tag: 'line', attrs: { x1: '20', y1: '12', x2: '20', y2: '3' } },
  ],
  listPlus: [
    { tag: 'line', attrs: { x1: '4', y1: '6', x2: '15', y2: '6' } },
    { tag: 'line', attrs: { x1: '4', y1: '12', x2: '15', y2: '12' } },
    { tag: 'line', attrs: { x1: '4', y1: '18', x2: '11', y2: '18' } },
    { tag: 'path', attrs: { d: 'M18 14v6M15 17h6' } },
  ],
  slash: [
    { tag: 'rect', attrs: { x: '3', y: '3', width: '18', height: '18', rx: '4' } },
    { tag: 'line', attrs: { x1: '14.5', y1: '7.5', x2: '9.5', y2: '16.5' } },
  ],
  atSign: [
    { tag: 'circle', attrs: { cx: '12', cy: '12', r: '4' } },
    { tag: 'path', attrs: { d: 'M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-3.92 7.94' } },
  ],
  terminal: [
    { tag: 'polyline', attrs: { points: '4 17 10 11 4 5' } },
    { tag: 'line', attrs: { x1: '12', y1: '19', x2: '20', y2: '19' } },
  ],
  activity: [
    { tag: 'polyline', attrs: { points: '22 12 18 12 15 21 9 3 6 12 2 12' } },
  ],
  helpCircle: [
    { tag: 'circle', attrs: { cx: '12', cy: '12', r: '9' } },
    { tag: 'path', attrs: { d: 'M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3' } },
    { tag: 'circle', attrs: { cx: '12', cy: '17', r: '0.6' } },
  ],
  waves: [
    { tag: 'path', attrs: { d: 'M2 9c2.5-2 4.5-2 7 0s4.5 2 7 0 4.5-2 6 0' } },
    { tag: 'path', attrs: { d: 'M2 15c2.5-2 4.5-2 7 0s4.5 2 7 0 4.5-2 6 0' } },
  ],
  smartphone: [
    { tag: 'rect', attrs: { x: '6', y: '2', width: '12', height: '20', rx: '2.5' } },
    { tag: 'line', attrs: { x1: '12', y1: '18', x2: '12.01', y2: '18' } },
  ],
  radio: [
    { tag: 'circle', attrs: { cx: '12', cy: '12', r: '2' } },
    { tag: 'path', attrs: { d: 'M16.24 7.76a6 6 0 0 1 0 8.49' } },
    { tag: 'path', attrs: { d: 'M7.76 16.24a6 6 0 0 1 0-8.49' } },
    { tag: 'path', attrs: { d: 'M19.07 4.93a10 10 0 0 1 0 14.14' } },
    { tag: 'path', attrs: { d: 'M4.93 19.07a10 10 0 0 1 0-14.14' } },
  ],
};

export function svgIcon(name: IconName, size = 16, className?: string): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.85');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  if (className) {
    svg.setAttribute('class', className);
  }
  const shapes = ICON_SHAPES[name] || ICON_SHAPES.spark;
  for (const spec of shapes) {
    const child = document.createElementNS(SVG_NS, spec.tag);
    for (const [attr, val] of Object.entries(spec.attrs)) {
      child.setAttribute(attr, val);
    }
    svg.appendChild(child);
  }
  return svg;
}

/* ============================================================================
 * 16x16 Zero-Dependency Duotone Icon System (svg-icon-craft contract)
 * - Strict 16x16 viewBox, currentColor + --icon-tone-opacity secondary tier
 * - Monochrome semantic whitelist for directional/action symbols
 * - True SVG <mask> 1px transparent cutouts for overlapping compositions
 * ============================================================================ */

export type DuotoneIconName =
  | 'filePlus'
  | 'folderPlus'
  | 'sortOrder'
  | 'collapseAll'
  | 'locateFile'
  | 'splitPane'
  | 'treeView'
  | 'flatView'
  | 'searchMini'
  | 'folderClosed'
  | 'folderOpen'
  | 'fileSheet'
  | 'pinSheet'
  | 'chevronRight'
  | 'chevronDown';

interface DuotoneNodeSpec {
  tag: 'path' | 'rect' | 'circle' | 'line';
  attrs: Record<string, string>;
  tone?: 'solid' | 'secondary' | 'stroke';
  masked?: boolean;
}

interface DuotoneIconDef {
  maskKnockouts?: Array<{ tag: 'path' | 'rect' | 'circle' | 'line'; attrs: Record<string, string> }>;
  nodes: DuotoneNodeSpec[];
}

let duotoneMaskSeq = 0;

const DUOTONE_DEFS: Record<DuotoneIconName, DuotoneIconDef> = {
  // PORTRAIT document sheet (R=2.75) + true 1px mask gap + monochrome solid '+'
  filePlus: {
    maskKnockouts: [
      {
        tag: 'path',
        attrs: {
          d: 'M11.8 8.7v5.4M9.1 11.4h5.4',
          stroke: '#000',
          'stroke-width': '3.0',
          'stroke-linecap': 'round',
        },
      },
    ],
    nodes: [
      {
        tag: 'rect',
        attrs: { x: '2.2', y: '1.6', width: '9.4', height: '12.6', rx: '2.75' },
        tone: 'secondary',
        masked: true,
      },
      {
        tag: 'path',
        attrs: { d: 'M4.7 5.2h4.4M4.7 8.1h3.1', 'stroke-width': '1.45' },
        tone: 'stroke',
        masked: true,
      },
      {
        tag: 'path',
        attrs: { d: 'M11.8 9.0v4.8M9.4 11.4h4.8', 'stroke-width': '1.6' },
        tone: 'stroke',
      },
    ],
  },
  // LANDSCAPE folder silhouette (R=2.75) + true 1px mask gap + monochrome solid '+'
  folderPlus: {
    maskKnockouts: [
      {
        tag: 'path',
        attrs: {
          d: 'M11.7 8.5v5.2M9.1 11.1h5.2',
          stroke: '#000',
          'stroke-width': '3.0',
          'stroke-linecap': 'round',
        },
      },
    ],
    nodes: [
      {
        tag: 'path',
        attrs: {
          d: 'M1.6 4.8C1.6 3.5 2.65 2.45 3.95 2.45h2.25c.72 0 1.38.36 1.76.96l.36.56c.22.34.6.54 1.0.54h2.73c1.3 0 2.35 1.05 2.35 2.35v4.34c0 1.3-1.05 2.35-2.35 2.35H3.95c-1.3 0-2.35-1.05-2.35-2.35V4.8z',
        },
        tone: 'secondary',
        masked: true,
      },
      {
        tag: 'path',
        attrs: { d: 'M11.7 8.8v4.6M9.4 11.1h4.6', 'stroke-width': '1.6' },
        tone: 'stroke',
      },
    ],
  },
  // Rule C monochrome semantic whitelist: dual directional sort arrows (100% solid)
  sortOrder: {
    nodes: [
      {
        tag: 'path',
        attrs: {
          d: 'M5.2 3.1v9.8M2.9 5.4L5.2 3.1l2.3 2.3M10.8 12.9V3.1M8.5 10.6l2.3 2.3 2.3-2.3',
          'stroke-width': '1.5',
        },
        tone: 'stroke',
      },
    ],
  },
  // Stacked hierarchy fold with true 1px center mask gap + monochrome inward chevrons
  collapseAll: {
    maskKnockouts: [
      {
        tag: 'path',
        attrs: {
          d: 'M4.8 3.2L8 6.1l3.2-2.9M4.8 12.8L8 9.9l3.2 2.9',
          stroke: '#000',
          'stroke-width': '3.0',
          'stroke-linecap': 'round',
          'stroke-linejoin': 'round',
        },
      },
    ],
    nodes: [
      {
        tag: 'rect',
        attrs: { x: '2.1', y: '7.1', width: '11.8', height: '1.8', rx: '0.9' },
        tone: 'secondary',
        masked: true,
      },
      {
        tag: 'path',
        attrs: {
          d: 'M4.9 3.3L8 6.1l3.1-2.8M4.9 12.7L8 9.9l3.1 2.8',
          'stroke-width': '1.55',
        },
        tone: 'stroke',
      },
    ],
  },
  // Monochrome optical reticle for locating active file
  locateFile: {
    nodes: [
      {
        tag: 'circle',
        attrs: { cx: '8', cy: '8', r: '4.1', 'stroke-width': '1.45' },
        tone: 'stroke',
      },
      {
        tag: 'circle',
        attrs: { cx: '8', cy: '8', r: '1.35' },
        tone: 'solid',
      },
      {
        tag: 'path',
        attrs: { d: 'M8 1.6v1.8M8 12.6v1.8M1.6 8h1.8M12.6 8h1.8', 'stroke-width': '1.45' },
        tone: 'stroke',
      },
    ],
  },
  // LANDSCAPE dual-pane window (R=2.75) with true 1px SVG <mask> transparent divider seam
  splitPane: {
    maskKnockouts: [
      {
        tag: 'line',
        attrs: { x1: '6.6', y1: '1.6', x2: '6.6', y2: '14.4', stroke: '#000', 'stroke-width': '2.1' },
      },
    ],
    nodes: [
      {
        tag: 'rect',
        attrs: { x: '1.6', y: '2.4', width: '12.8', height: '11.2', rx: '2.75' },
        tone: 'secondary',
        masked: true,
      },
      {
        tag: 'path',
        attrs: {
          d: 'M4.35 2.4h1.35v11.2H4.35C2.83 13.6 1.6 12.37 1.6 10.85V5.15C1.6 3.63 2.83 2.4 4.35 2.4z',
        },
        tone: 'solid',
      },
      {
        tag: 'path',
        attrs: { d: 'M8.7 5.7h3.5M8.7 8.3h3.5M8.7 10.9h2.2', 'stroke-width': '1.35' },
        tone: 'stroke',
      },
    ],
  },
  // Hierarchical folder tree view glyph
  treeView: {
    nodes: [
      {
        tag: 'rect',
        attrs: { x: '2', y: '2.2', width: '5.6', height: '3.2', rx: '1.15' },
        tone: 'solid',
      },
      {
        tag: 'rect',
        attrs: { x: '7.6', y: '6.6', width: '6.4', height: '2.8', rx: '1.15' },
        tone: 'secondary',
      },
      {
        tag: 'rect',
        attrs: { x: '7.6', y: '11', width: '5.2', height: '2.8', rx: '1.15' },
        tone: 'secondary',
      },
      {
        tag: 'path',
        attrs: { d: 'M4.4 5.6v6.8h2.6M4.4 8h2.6', 'stroke-width': '1.4' },
        tone: 'stroke',
      },
    ],
  },
  // Clean flat list rows
  flatView: {
    nodes: [
      { tag: 'rect', attrs: { x: '2', y: '2.7', width: '12', height: '2.4', rx: '1.15' }, tone: 'solid' },
      { tag: 'rect', attrs: { x: '2', y: '6.8', width: '12', height: '2.4', rx: '1.15' }, tone: 'secondary' },
      { tag: 'rect', attrs: { x: '2', y: '10.9', width: '9.2', height: '2.4', rx: '1.15' }, tone: 'secondary' },
    ],
  },
  // Monochrome search glass
  searchMini: {
    nodes: [
      { tag: 'circle', attrs: { cx: '7.1', cy: '7.1', r: '4.3', 'stroke-width': '1.55' }, tone: 'stroke' },
      { tag: 'path', attrs: { d: 'M10.4 10.4l3.3 3.3', 'stroke-width': '1.6' }, tone: 'stroke' },
    ],
  },
  // Duotone LANDSCAPE folder (closed — single non-overlapping secondary volume + crisp solid spine)
  folderClosed: {
    nodes: [
      {
        tag: 'path',
        attrs: {
          d: 'M1.8 4.9C1.8 3.65 2.8 2.65 4.05 2.65h2.15c.68 0 1.32.34 1.68.92l.32.5c.22.34.58.53.98.53h2.77c1.25 0 2.25 1.0 2.25 2.25v4.3c0 1.25-1.0 2.25-2.25 2.25H4.05c-1.25 0-2.25-1.0-2.25-2.25V4.9z',
        },
        tone: 'secondary',
      },
      {
        tag: 'path',
        attrs: { d: 'M4.4 7.8h7.2', 'stroke-width': '1.4' },
        tone: 'stroke',
      },
    ],
  },
  // Duotone LANDSCAPE folder (open)
  folderOpen: {
    nodes: [
      {
        tag: 'path',
        attrs: {
          d: 'M1.8 4.7C1.8 3.5 2.8 2.55 4.0 2.55h2.1c.66 0 1.28.34 1.64.9l.3.46c.22.33.58.52.97.52h2.74c1.15 0 2.1.9 2.15 2.04H3.6c-1.0 0-1.8.8-1.8 1.8V4.7z',
        },
        tone: 'secondary',
      },
      {
        tag: 'path',
        attrs: {
          d: 'M2.35 6.8h11.3c.96 0 1.66.9 1.42 1.84l-.9 3.46c-.2.78-.9 1.32-1.7 1.32H3.53c-.8 0-1.5-.54-1.7-1.32l-.9-3.46C.69 7.7 1.39 6.8 2.35 6.8z',
        },
        tone: 'solid',
      },
    ],
  },
  // Duotone PORTRAIT file sheet
  fileSheet: {
    nodes: [
      {
        tag: 'rect',
        attrs: { x: '2.8', y: '1.6', width: '10.4', height: '12.8', rx: '2.25' },
        tone: 'secondary',
      },
      {
        tag: 'path',
        attrs: { d: 'M5.2 6.0h5.6M5.2 9.1h3.8', 'stroke-width': '1.45' },
        tone: 'stroke',
      },
    ],
  },
  // Duotone PORTRAIT pinned note sheet with solid top anchor dot
  pinSheet: {
    nodes: [
      {
        tag: 'rect',
        attrs: { x: '2.8', y: '1.6', width: '10.4', height: '12.8', rx: '2.25' },
        tone: 'secondary',
      },
      {
        tag: 'circle',
        attrs: { cx: '8', cy: '5.5', r: '1.5' },
        tone: 'solid',
      },
      {
        tag: 'path',
        attrs: { d: 'M5.4 9.6h5.2', 'stroke-width': '1.45' },
        tone: 'stroke',
      },
    ],
  },
  // Monochrome carets (Rule C: strictly 100% solid)
  chevronRight: {
    nodes: [
      { tag: 'path', attrs: { d: 'M6.2 4.3L10.1 8l-3.9 3.7', 'stroke-width': '1.65' }, tone: 'stroke' },
    ],
  },
  chevronDown: {
    nodes: [
      { tag: 'path', attrs: { d: 'M4.3 6.2L8 10.1l3.7-3.9', 'stroke-width': '1.65' }, tone: 'stroke' },
    ],
  },
};

export function duotoneIcon(name: DuotoneIconName, size = 14, className?: string): SVGSVGElement {
  const def = DUOTONE_DEFS[name];
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', className ? `vs-duo-icon ${className}` : 'vs-duo-icon');

  let maskId = '';
  if (def.maskKnockouts && def.maskKnockouts.length > 0) {
    duotoneMaskSeq += 1;
    maskId = `ic-duo-${name}-${duotoneMaskSeq}`;
    const defs = document.createElementNS(SVG_NS, 'defs');
    const mask = document.createElementNS(SVG_NS, 'mask');
    mask.setAttribute('id', maskId);
    const bg = document.createElementNS(SVG_NS, 'rect');
    bg.setAttribute('width', '16');
    bg.setAttribute('height', '16');
    bg.setAttribute('fill', '#fff');
    mask.appendChild(bg);
    for (const ko of def.maskKnockouts) {
      const kEl = document.createElementNS(SVG_NS, ko.tag);
      for (const [attr, val] of Object.entries(ko.attrs)) {
        kEl.setAttribute(attr, val);
      }
      mask.appendChild(kEl);
    }
    defs.appendChild(mask);
    svg.appendChild(defs);
  }

  for (const spec of def.nodes) {
    const child = document.createElementNS(SVG_NS, spec.tag);
    for (const [attr, val] of Object.entries(spec.attrs)) {
      child.setAttribute(attr, val);
    }
    if (spec.tone === 'stroke') {
      child.setAttribute('fill', 'none');
      child.setAttribute('stroke', 'currentColor');
      child.setAttribute('stroke-linecap', 'round');
      child.setAttribute('stroke-linejoin', 'round');
    } else {
      child.setAttribute('fill', 'currentColor');
      if (spec.tone === 'secondary') {
        child.setAttribute('fill-opacity', 'var(--icon-tone-opacity, 0.38)');
      } else {
        child.setAttribute('fill-opacity', '1');
      }
    }
    if (spec.masked && maskId) {
      child.setAttribute('mask', `url(#${maskId})`);
    }
    svg.appendChild(child);
  }
  return svg;
}
