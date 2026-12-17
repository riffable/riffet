// Out-of-the-box playbook for the turn-based card-game tools. Pure text so the guide is easy to
// unit-test and stays in sync with the calibrated defaults in `GameProfiles.kt` /
// `BUILTIN_PROFILE_ROIS` in `crop-rois.ts`.

export type GameHelpId = 'hearthstone' | 'doudizhu' | 'mahjong';

export const GAME_HELP_IDS: readonly GameHelpId[] = ['hearthstone', 'doudizhu', 'mahjong'];

const COORD_BASICS = [
  '坐标约定：所有点和矩形都是归一化 0..999（x 相对宽度、y 相对高度），与 game_observe_board 返回的网格图一致；网格每 100 一条线并标注数值，线的位置就是该坐标。',
  '小字牌面看不清时，对 game_observe_board / game_wait_turn / game_play 传 cropRois（如手牌区 {left:150,top:780,right:850,bottom:999}），服务端会从原图裁出高清局部并放大，作为额外图片块返回；或传 includeHandCrop:true 自动裁 handRoi/boardRoi。cropGrid:true 可在局部图上再叠一层局部 0..999 网格。',
  '推荐流程：game_observe_board（必要时带 cropRois/includeHandCrop）→ 读图确定坐标 → game_wait_turn 等自己回合 → game_play 执行动作（默认返回动作后棋盘）。',
].join('\n');

const DRAG_GUIDE = [
  '弧线拖牌 drag_card：{type:"drag_card", from:{x,y}（手牌中心）, to:{x,y}（出牌区/目标格）, arcHeight?（负数向上抬升，默认 -80）, durationMs?（默认 380）}。',
  '手牌通常在屏幕底部扇形排列：从目标牌的中心起拖，拖到棋盘中部的落牌区；arcHeight 保持负值让牌沿弧线飞起，避免被相邻牌挡住。',
].join('\n');

const SELECT_GUIDE = [
  '连选出牌 select_and_play：{type:"select_and_play", cardPoints:[{x,y},...], confirmPoint:{x,y}, tapDelayMs?}。先依次点选多张牌，再点“出牌/确认”按钮；斗地主出顺子/连对、麻将暗杠或多选时使用。',
  '单张出牌也可以用一个 drag_card 或先 tap 选牌再 tap 确认；select_and_play 会在同一独占手势租约内完成，不会被其他规则打断。',
].join('\n');

const WAIT_GUIDE = [
  'wait_turn ROI 配置：rois 传 {left,top,right,bottom} 数组（0..999，也接受 [l,t,r,b]），默认用 profile 的 turnWatchRois；minChangeRatio 控制相对基线帧的像素变化比例（默认约 0.05）。',
  '确定性亮度判定 lumaCondition：{roi:{...}, mode:"above"|"below", threshold:0..255}，直接计算 ROI 平均亮度（0..255），不依赖基线。按钮亮起/高亮用 above（炉石绿色结束回合、斗地主高亮“出牌”），按钮变暗/禁用用 below。',
  '阈值标定：先 game_observe_board 看按钮状态，必要时用 cropRois 裁 turnButtonRoi 区域；亮态均值通常 140..220，暗态 40..110，取中间值即可。返回字段 lumaMean/lumaMatched 可用于判断阈值是否合适。',
].join('\n');

interface GamePlaybook {
  id: GameHelpId;
  title: string;
  packages: string;
  specifics: string[];
  example: string;
}

const PLAYBOOKS: Record<GameHelpId, GamePlaybook> = {
  hearthstone: {
    id: 'hearthstone',
    title: '炉石传说 Hearthstone',
    packages: 'com.blizzard.wtcg.hearthstone',
    specifics: [
      '横屏。右侧竖向椭圆“结束回合”按钮：turnButtonRoi {852,388,978,612}，按钮中心 endTurnPoint {905,500}；你的回合按钮发绿光，对手回合变暗。',
      '底部手牌扇形 handRoi {150,780,850,999}；棋盘 boardRoi {120,120,880,760}。',
      '出牌：从手牌中心 drag_card 到棋盘对应格（to 一般在 y≈300..550 的己方半场）；打出随从后若要攻击，先 tap 己方随从再 tap 敌方目标。',
      '结束回合：直接 tap {x:905,y:500}，或用 wait_turn + lumaCondition 等按钮变亮后再点。',
    ],
    example: [
      '{"actions":[',
      '  {"type":"drag_card","from":{"x":500,"y":900},"to":{"x":500,"y":420},"arcHeight":-90},',
      '  {"type":"tap","point":{"x":905,"y":500},"label":"end turn"}',
      ']}',
    ].join('\n'),
  },
  doudizhu: {
    id: 'doudizhu',
    title: '欢乐斗地主 Dou Dizhu',
    packages: 'com.qqgame.hlddz',
    specifics: [
      '横屏。右下操作行依次为“不出 / 提示 / 出牌”，出牌按钮 turnButtonRoi {818,692,962,828}，中心约 {870,760}；选中合法牌型后“出牌”高亮。',
      '底部手牌 handRoi {40,830,960,999}，牌多且重叠，务必用 cropRois/includeHandCrop 放大逐张读。',
      '出牌优先用 select_and_play：按读到的牌面坐标依次 tap 选中，再 tap 出牌按钮 {870,760}；不要用拖拽，斗地主是点选式。',
      '不要牌时 tap“不出”（操作行左侧，约 {600,760}，以网格实测为准）。',
    ],
    example: [
      '{"actions":[',
      '  {"type":"select_and_play","cardPoints":[{"x":300,"y":920},{"x":380,"y":920},{"x":460,"y":920}],',
      '   "confirmPoint":{"x":870,"y":760},"tapDelayMs":120}',
      ']}',
    ].join('\n'),
  },
  mahjong: {
    id: 'mahjong',
    title: '欢乐麻将 Mahjong',
    packages: 'com.tencent.qqgame.mj / com.qqgame.mj',
    specifics: [
      '横屏。没有单一结束回合按钮；可操作时牌桌下方出现“吃 / 碰 / 杠 / 胡”提示条，turnButtonRoi {280,600,720,770} 即该条区域。',
      '手牌 handRoi {120,820,880,999}；牌河/桌面 boardRoi {150,150,850,700}。',
      '打牌：drag_card 从手牌中心向上弧线拖到牌河（to 约 {500,500}），或先 tap 手牌再 tap 打出确认。',
      '响应提示：tap 对应“碰/杠/胡”按钮中心（先 crop 提示条读坐标）；吃牌后按提示选择组合。',
    ],
    example: [
      '{"actions":[',
      '  {"type":"drag_card","from":{"x":520,"y":930},"to":{"x":520,"y":520},"arcHeight":-70,"durationMs":420}',
      ']}',
    ].join('\n'),
  },
};

/** Build the `game_help` guide for one game, or the full combined guide when id is omitted. */
export function buildGameHelp(game?: string): { game: string; guide: string } {
  if (game === undefined) {
    const sections = GAME_HELP_IDS.map(id => buildGameHelp(id).guide).join('\n\n');
    return {
      game: 'all',
      guide: [
        '# 回合制卡牌游戏助手指南（炉石 / 斗地主 / 麻将）',
        COORD_BASICS,
        '',
        '## 通用动作',
        DRAG_GUIDE,
        SELECT_GUIDE,
        WAIT_GUIDE,
        '',
        sections,
      ].join('\n'),
    };
  }
  const playbook = PLAYBOOKS[game as GameHelpId];
  if (!playbook) {
    throw new Error(`unknown game '${game}'; expected one of ${GAME_HELP_IDS.join(', ')}`);
  }
  return {
    game: playbook.id,
    guide: [
      `# ${playbook.title} 开箱指南`,
      `包名：${playbook.packages}（需机主在 App 内批准）`,
      '',
      COORD_BASICS,
      '',
      '## 本作要点',
      ...playbook.specifics.map(line => `- ${line}`),
      '',
      '## 弧线拖牌',
      DRAG_GUIDE,
      '',
      '## 连选出牌',
      SELECT_GUIDE,
      '',
      '## 等待回合与 ROI',
      WAIT_GUIDE,
      '',
      '## game_play 示例',
      '```json',
      playbook.example,
      '```',
    ].join('\n'),
  };
}
