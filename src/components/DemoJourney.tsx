/**
 * DemoJourney — scripted, branching walkthrough for presenting the app.
 *
 * Plays one fictional customer (STT 08 · Nguyễn Văn Kiến, iPhone 17 Pro Max
 * 512GB | Cam) through the real event flow, with the coordinator making live
 * routing decisions AND picking the specific desk at every counter, via
 * on-board popups. The board isn't empty when Kiến arrives — STT 01–07 are a
 * fixed background of customers already checked in and dispatched earlier
 * (see BACKGROUND_ROSTER), so the event reads as already in progress.
 *
 * Route chosen at check-in:
 *   Có thu cũ            → [pick Thu cũ] → (chờ điều phối) → [pick Tư vấn] → [backup?] …
 *   Không thu cũ         →                                   [pick Tư vấn] → [backup?] …
 *   Có ưu đãi thanh toán →                                   [pick Tư vấn] → [backup?] … (Thu cũ comes LAST, not skipped)
 *
 * [backup?] asked after Tư vấn — for "Có thu cũ" / "Không thu cũ", Thu cũ is already
 * done or skipped, so this is the second-to-last decision:
 *   Có backup    → (chờ điều phối) → [pick Backup] → End Flow
 *   Không backup →                                    End Flow
 *
 * [backup?] for "Có ưu đãi thanh toán" — Thu cũ still has to happen, inserted after
 * backup (or right after Tư vấn if backup is skipped), always via a dispatch wait:
 *   Có backup    → (chờ điều phối) → [pick Backup] → (chờ điều phối) → [pick Thu cũ] → End Flow
 *   Không backup →                                    (chờ điều phối) → [pick Thu cũ] → End Flow
 *
 * "[pick X]" is a desk-picker popup (grid of every real desk in that cluster) — the
 * coordinator chooses the specific desk (e.g. TC3, not just "some Thu cũ desk"); the
 * customer then shows up on exactly that desk, board-wide, until the next stage.
 *
 * Whenever the route involves a real trade-in device (every route except "Không thu
 * cũ"), every Thu cũ AND Backup stop asks "Khách có thu máy cũ tại đây không?" —
 * the device might still be needed for backup/payment and not actually handed over
 * yet. Answering "Có" sets `deviceAccepted: true`; "Không" leaves whatever was set
 * before untouched, so a later stage can still say "Có" and finalize it. Because
 * this question doesn't apply to "Không thu cũ" at all, that route keeps its own
 * plain (unforked, un-asked) Tư vấn/Backup nodes — see `tv-desk`/`bk-desk` vs. the
 * `-tradein` variants used by "Có thu cũ".
 *
 * Demo mode fully replaces the board data with a synthetic, empty-by-default state
 * (see `buildDemoBoard`) and flips only the relevant desk/zone per node — so the
 * board behaves like the real dashboard reacting to a live customer, with everything
 * else idle. Playback is manual — each node holds until the presenter advances it
 * (Tiếp theo, a scenario choice, or a desk pick).
 */
import { useCallback, useMemo, useState } from 'react';
import { ALL_POSITIONS } from '@/config/layoutConfig';
import {
  computeSummary,
  type ClusterKey,
  type DashboardSummary,
  type DeskCustomer,
  type DeskData,
  type WaitingCustomer,
} from '@/types/desk';
import { WAITING_ZONE_ANCHOR } from './LayoutDashboard';

/** Edits to the customer record applied when a choice is picked, or a node is entered. */
interface CustomerEffects {
  deviceAccepted?: boolean;
  paymentNote?: string | null;
  /** The "Thu cũ check" column — the coordinator's literal choice, not just a boolean. */
  oldDeviceCheck?: string | null;
}

/** One option in a scenario popup — picking it routes to `next` and optionally edits the customer record. */
export interface DemoChoice {
  label: string;
  next: string;
  effects?: CustomerEffects;
}

export interface DemoNode {
  id: string;
  x: number;
  y: number;
  /**
   * This node represents "customer at a desk in this cluster" — the *specific* desk
   * comes from whatever was last picked (see `pickedDeskId`), not from this node, so
   * the same node always reflects the coordinator's actual choice (x/y included).
   */
  cluster?: ClusterKey;
  /** Parks the customer in a waiting zone instead of a desk. */
  zone?: 'checkin' | 'dispatch';
  /** For zone:'dispatch' — which cluster they just finished. */
  fromCluster?: ClusterKey;
  /** Marks the final "hoàn tất hành trình" node. */
  endFlow?: boolean;
  /** Small badge above the lower-third/popup title, e.g. "ĐIỀU PHỐI". */
  tag: string;
  title: string;
  description: string;
  /** Plain node: id of the next node (absent = terminal). Mutually exclusive with `choices`/`pickCluster`. */
  next?: string;
  /** Decision node: shows a scenario popup with these options instead of a plain "next". */
  choices?: DemoChoice[];
  /** Desk-picker node: shows every real desk in this cluster; picking one advances to `next`. */
  pickCluster?: ClusterKey;
  /**
   * Applied when this node is entered via a plain `next` (not a choice). Only safe on nodes
   * reached exactly one way (or from predecessors that all want the same effect) — a node
   * reachable with conflicting intents must keep its effects on the specific `DemoChoice`
   * edge instead, not here.
   */
  effects?: CustomerEffects;
}

function findPosition(id: string): { x: number; y: number } {
  const pos = ALL_POSITIONS.find((p) => p.id === id);
  if (!pos) throw new Error(`DemoJourney: unknown desk id "${id}"`);
  return { x: pos.x, y: pos.y };
}

// Center of the "Cổng" (exit gate) region in LayoutDashboard:
// left-[42%] top-[88%] h-[8%] w-[16%] → symbolic last stop of the journey.
const GATE_ANCHOR = { x: 50, y: 92 };

const STAGE_LABEL: Record<ClusterKey, string> = {
  tradein: 'Thu cũ',
  consult: 'Tư vấn',
  backup: 'Backup',
};

/**
 * Literal values for the "Thu cũ check" column — matches the real Lark field's
 * formula output verbatim (emoji + wording), same pattern as "Check nghiệm thu".
 * `oldDeviceCheckTone()` in CustomerPopover/WaitingPopover matches by keyword
 * ("không" / "sau" / "có"), so these still tone correctly without further changes.
 */
const OLD_DEVICE_CHECK = {
  yes: '✅ CÓ THU CŨ ✅',
  no: '❌ KHÔNG THU CŨ ❌',
  later: '♻️ THU CŨ SAU ♻️',
} as const;

// Fallback anchors for "at a picked desk" nodes, only ever visible if somehow rendered
// before any pick has been made (shouldn't happen in normal play).
const CLUSTER_FALLBACK_POS: Record<ClusterKey, { x: number; y: number }> = {
  tradein: findPosition('TC1'),
  consult: findPosition('TV1'),
  backup: findPosition('BK1'),
};

const PICK_TITLE: Record<ClusterKey, string> = {
  tradein: 'Chọn bàn Thu cũ cho khách',
  consult: 'Chọn bàn Tư vấn cho khách',
  backup: 'Chọn bàn Backup cho khách',
};
const PICK_DESC: Record<ClusterKey, string> = {
  tradein: 'Điều phối viên chọn bàn Thu cũ còn trống để tiếp nhận khách.',
  consult: 'Điều phối viên chọn bàn Tư vấn còn trống để tiếp nhận khách.',
  backup: 'Điều phối viên chọn bàn Backup còn trống để tiếp nhận khách.',
};
const VISIT_TITLE: Record<ClusterKey, string> = {
  tradein: 'Thu máy cũ, định giá thu đổi',
  consult: 'Tư vấn sản phẩm mới',
  backup: 'Backup máy & cài eSIM',
};
const VISIT_DESC: Record<ClusterKey, string> = {
  tradein: 'Nhân viên kiểm tra và định giá máy cũ cho khách.',
  consult: 'Nhân viên tư vấn sản phẩm, gói bảo hành mở rộng và phụ kiện phù hợp cho khách.',
  backup: 'Nhân viên hỗ trợ khách backup máy và cài eSIM, hỗ trợ thu máy cũ (nếu có).',
};

/** Builds a "pick a desk in this cluster" node. */
function pickerNode(
  id: string,
  cluster: ClusterKey,
  next: string,
  inherit: Pick<DemoNode, 'x' | 'y' | 'zone' | 'fromCluster'>,
): DemoNode {
  return {
    id,
    ...inherit,
    pickCluster: cluster,
    tag: 'ĐIỀU PHỐI',
    title: PICK_TITLE[cluster],
    description: PICK_DESC[cluster],
    next,
  };
}

/** Builds an "at whichever desk was picked" node. */
function visitNode(id: string, cluster: ClusterKey, next: string | undefined, effects?: CustomerEffects): DemoNode {
  return {
    id,
    ...CLUSTER_FALLBACK_POS[cluster],
    cluster,
    tag: STAGE_LABEL[cluster].toUpperCase(),
    title: VISIT_TITLE[cluster],
    description: VISIT_DESC[cluster],
    next,
    effects,
  };
}

const CHECKIN_INHERIT = { ...WAITING_ZONE_ANCHOR.checkin, zone: 'checkin' as const };
const DISPATCH_INHERIT = { ...WAITING_ZONE_ANCHOR.dispatch, zone: 'dispatch' as const };

export const DEMO_NODES: Record<string, DemoNode> = {
  checkin: {
    id: 'checkin',
    ...CHECKIN_INHERIT,
    tag: 'CHECK-IN',
    title: 'Khách check-in, nhận số thứ tự',
    description: 'Khách quét mã hoặc đăng ký tại quầy để nhận STT, bắt đầu hành trình trải nghiệm.',
    next: 'route-decision',
  },
  'route-decision': {
    id: 'route-decision',
    // Same anchor/zone as checkin — the customer hasn't moved yet, just deciding the route.
    ...CHECKIN_INHERIT,
    tag: 'ĐIỀU PHỐI',
    title: 'Khách có mang máy cũ để thu không?',
    description: 'Điều phối viên chọn hướng xử lý phù hợp cho khách.',
    choices: [
      {
        label: 'Có thu cũ',
        next: 'pick-tc-1',
        // deviceAccepted stays false here — the device isn't actually collected until
        // tc-desk (or bk-desk-tradein) confirms it; the customer just intends to trade in.
        effects: { deviceAccepted: false, paymentNote: null, oldDeviceCheck: OLD_DEVICE_CHECK.yes },
      },
      {
        label: 'Không thu cũ',
        next: 'pick-tv-1',
        effects: { deviceAccepted: false, paymentNote: null, oldDeviceCheck: OLD_DEVICE_CHECK.no },
      },
      {
        label: 'Có dùng ưu đãi thanh toán',
        // Thu cũ isn't skipped on this route — it's just deferred to the end (see tc-desk-promo below),
        // so "Thu cũ check" reads OLD_DEVICE_CHECK.later until that stage actually happens.
        next: 'pick-tv-1-promo',
        effects: { deviceAccepted: false, paymentNote: 'Có áp dụng ưu đãi thanh toán', oldDeviceCheck: OLD_DEVICE_CHECK.later },
      },
    ],
  },

  // ── "Có thu cũ" route ─────────────────────────────────────────────────────
  'pick-tc-1': pickerNode('pick-tc-1', 'tradein', 'tc-desk', CHECKIN_INHERIT),
  'tc-desk': {
    id: 'tc-desk',
    ...CLUSTER_FALLBACK_POS.tradein,
    cluster: 'tradein',
    tag: 'THU CŨ',
    title: 'Khách có thu máy cũ tại đây không?',
    description: 'Điều phối viên xác nhận: thu máy cũ ngay tại khâu Thu cũ, hay khách cần giữ máy để backup và thanh toán trước.',
    choices: [
      { label: 'Có, thu máy cũ tại đây', next: 'dispatch-tv1', effects: { deviceAccepted: true, oldDeviceCheck: OLD_DEVICE_CHECK.yes } },
      { label: 'Không, khách cần giữ máy', next: 'dispatch-tv1', effects: { deviceAccepted: false } },
    ],
  },
  'dispatch-tv1': {
    id: 'dispatch-tv1',
    ...DISPATCH_INHERIT,
    fromCluster: 'tradein',
    tag: 'ĐANG ĐIỀU PHỐI',
    title: 'Hoàn tất Thu cũ — chờ chuyển bước',
    description: 'Khách vừa xong khâu Thu cũ, đang chờ điều phối viên đưa sang khu Tư vấn.',
    next: 'pick-tv-2',
  },
  // Forks away from the shared tv-desk/backup-decision/bk-desk chain below — Thu
  // cũ customers still get asked again at Backup, Không-thu-cũ customers never do.
  'pick-tv-2': pickerNode('pick-tv-2', 'consult', 'tv-desk-tradein', { ...DISPATCH_INHERIT, fromCluster: 'tradein' }),
  'tv-desk-tradein': visitNode('tv-desk-tradein', 'consult', 'backup-decision-tradein'),
  'backup-decision-tradein': {
    id: 'backup-decision-tradein',
    ...CLUSTER_FALLBACK_POS.consult,
    cluster: 'consult',
    tag: 'ĐIỀU PHỐI',
    title: 'Khách có cần qua Backup không?',
    description: 'Điều phối viên xác nhận bước tiếp theo sau khi Tư vấn hoàn tất.',
    choices: [
      { label: 'Có backup', next: 'dispatch-bk1-tradein' },
      { label: 'Không backup', next: 'endflow' },
    ],
  },
  'dispatch-bk1-tradein': {
    id: 'dispatch-bk1-tradein',
    ...DISPATCH_INHERIT,
    fromCluster: 'consult',
    tag: 'ĐANG ĐIỀU PHỐI',
    title: 'Hoàn tất Tư vấn — chờ chuyển bước',
    description: 'Khách vừa xong khâu Tư vấn, đang chờ điều phối viên đưa sang khu Backup.',
    next: 'pick-bk-1-tradein',
  },
  'pick-bk-1-tradein': pickerNode('pick-bk-1-tradein', 'backup', 'bk-desk-tradein', { ...DISPATCH_INHERIT, fromCluster: 'consult' }),
  'bk-desk-tradein': {
    id: 'bk-desk-tradein',
    ...CLUSTER_FALLBACK_POS.backup,
    cluster: 'backup',
    tag: 'BACKUP',
    title: 'Khách có thu máy cũ tại đây không?',
    description: 'Điều phối viên xác nhận: thu máy cũ tại khâu Backup, hay đã thu ở Thu cũ / khách vẫn cần giữ máy.',
    choices: [
      { label: 'Có, thu máy cũ tại đây', next: 'endflow', effects: { deviceAccepted: true, oldDeviceCheck: OLD_DEVICE_CHECK.yes } },
      { label: 'Không', next: 'endflow' },
    ],
  },

  // ── "Không thu cũ" route — plain, unforked chain; no device question anywhere. ──
  'pick-tv-1': pickerNode('pick-tv-1', 'consult', 'tv-desk', CHECKIN_INHERIT),
  'tv-desk': visitNode('tv-desk', 'consult', 'backup-decision'),
  'backup-decision': {
    id: 'backup-decision',
    // Same cluster as tv-desk — customer is still there while this is decided.
    ...CLUSTER_FALLBACK_POS.consult,
    cluster: 'consult',
    tag: 'ĐIỀU PHỐI',
    title: 'Khách có cần qua Backup không?',
    description: 'Điều phối viên xác nhận bước tiếp theo sau khi Tư vấn hoàn tất.',
    choices: [
      { label: 'Có backup', next: 'dispatch-bk1' },
      { label: 'Không backup', next: 'endflow' },
    ],
  },
  'dispatch-bk1': {
    id: 'dispatch-bk1',
    ...DISPATCH_INHERIT,
    fromCluster: 'consult',
    tag: 'ĐANG ĐIỀU PHỐI',
    title: 'Hoàn tất Tư vấn — chờ chuyển bước',
    description: 'Khách vừa xong khâu Tư vấn, đang chờ điều phối viên đưa sang khu Backup.',
    next: 'pick-bk-1',
  },
  'pick-bk-1': pickerNode('pick-bk-1', 'backup', 'bk-desk', { ...DISPATCH_INHERIT, fromCluster: 'consult' }),
  'bk-desk': visitNode('bk-desk', 'backup', 'endflow'),

  // ── "Có dùng ưu đãi thanh toán" route — same Tư vấn/Backup desks, but Thu cũ
  // is deferred to the very end instead of skipped. ─────────────────────────
  'pick-tv-1-promo': pickerNode('pick-tv-1-promo', 'consult', 'tv-desk-promo', CHECKIN_INHERIT),
  'tv-desk-promo': visitNode('tv-desk-promo', 'consult', 'backup-decision-promo'),
  'backup-decision-promo': {
    id: 'backup-decision-promo',
    ...CLUSTER_FALLBACK_POS.consult,
    cluster: 'consult',
    tag: 'ĐIỀU PHỐI',
    title: 'Khách có cần qua Backup không?',
    description: 'Điều phối viên xác nhận bước tiếp theo sau khi Tư vấn hoàn tất.',
    choices: [
      { label: 'Có backup', next: 'dispatch-bk1-promo' },
      { label: 'Không backup', next: 'dispatch-tc1-after-tv' },
    ],
  },
  'dispatch-bk1-promo': {
    id: 'dispatch-bk1-promo',
    ...DISPATCH_INHERIT,
    fromCluster: 'consult',
    tag: 'ĐANG ĐIỀU PHỐI',
    title: 'Hoàn tất Tư vấn — chờ chuyển bước',
    description: 'Khách vừa xong khâu Tư vấn, đang chờ điều phối viên đưa sang khu Backup.',
    next: 'pick-bk-promo',
  },
  'pick-bk-promo': pickerNode('pick-bk-promo', 'backup', 'bk-desk-promo', { ...DISPATCH_INHERIT, fromCluster: 'consult' }),
  'bk-desk-promo': {
    id: 'bk-desk-promo',
    ...CLUSTER_FALLBACK_POS.backup,
    cluster: 'backup',
    tag: 'BACKUP',
    title: 'Khách có thu máy cũ tại đây không?',
    description: 'Điều phối viên xác nhận: thu máy cũ tại khâu Backup, hay khách vẫn cần giữ máy — Thu cũ sẽ diễn ra sau nếu chưa thu.',
    choices: [
      { label: 'Có, thu máy cũ tại đây', next: 'dispatch-tc1-after-bk', effects: { deviceAccepted: true, oldDeviceCheck: OLD_DEVICE_CHECK.yes } },
      { label: 'Không, khách cần giữ máy', next: 'dispatch-tc1-after-bk' },
    ],
  },
  'dispatch-tc1-after-bk': {
    id: 'dispatch-tc1-after-bk',
    ...DISPATCH_INHERIT,
    fromCluster: 'backup',
    tag: 'ĐANG ĐIỀU PHỐI',
    title: 'Hoàn tất Backup — chờ chuyển bước',
    description: 'Khách vừa xong khâu Backup, đang chờ điều phối viên đưa sang khu Thu cũ.',
    next: 'pick-tc-promo-after-bk',
  },
  'dispatch-tc1-after-tv': {
    id: 'dispatch-tc1-after-tv',
    ...DISPATCH_INHERIT,
    fromCluster: 'consult',
    tag: 'ĐANG ĐIỀU PHỐI',
    title: 'Hoàn tất Tư vấn — chờ chuyển bước',
    description: 'Khách vừa xong khâu Tư vấn, đang chờ điều phối viên đưa sang khu Thu cũ.',
    next: 'pick-tc-promo-after-tv',
  },
  'pick-tc-promo-after-bk': pickerNode('pick-tc-promo-after-bk', 'tradein', 'tc-desk-promo', {
    ...DISPATCH_INHERIT,
    fromCluster: 'backup',
  }),
  'pick-tc-promo-after-tv': pickerNode('pick-tc-promo-after-tv', 'tradein', 'tc-desk-promo', {
    ...DISPATCH_INHERIT,
    fromCluster: 'consult',
  }),
  'tc-desk-promo': {
    id: 'tc-desk-promo',
    ...CLUSTER_FALLBACK_POS.tradein,
    cluster: 'tradein',
    tag: 'THU CŨ',
    title: 'Khách có thu máy cũ tại đây không?',
    description: 'Điều phối viên xác nhận lần cuối trước khi kết thúc hành trình.',
    choices: [
      { label: 'Có, thu máy cũ tại đây', next: 'endflow', effects: { deviceAccepted: true, oldDeviceCheck: OLD_DEVICE_CHECK.yes } },
      { label: 'Không', next: 'endflow' },
    ],
  },

  endflow: {
    id: 'endflow',
    ...GATE_ANCHOR,
    endFlow: true,
    tag: 'END FLOW',
    title: 'Hoàn tất hành trình khách hàng',
    description: 'Toàn bộ hành trình được ghi nhận — khách xuất hiện trong danh sách End Flow.',
  },
};

const START_NODE_ID = 'checkin';

/** The one tracked demo customer; `deviceAccepted`/`paymentNote` are edited live by scenario choices. */
const DEMO_CUSTOMER_BASE: DeskCustomer = {
  stt: '08',
  name: 'Nguyễn Văn Kiến',
  productName: 'iPhone 17 Pro Max 512GB | Cam',
  paymentNote: null,
  deviceAccepted: false,
  oldDeviceCheck: null,
};

interface BackgroundPerson {
  stt: string;
  name: string;
  productName: string;
  /** Desk they're currently occupying. */
  deskId?: string;
  /** In "chờ điều phối", having just finished this cluster. */
  fromCluster?: ClusterKey;
  /** Already fully done. */
  endFlow?: boolean;
  deviceAccepted?: boolean;
  /** The "Thu cũ check" column — same literal choices as Kiến's route-decision. */
  oldDeviceCheck?: string;
}

/**
 * STT 01–07 — customers who checked in and were dispatched before Kiến (STT 08)
 * arrived, so the board reads as a live event already in progress instead of
 * empty. Fixed/deterministic; shown for every node once the journey demo is
 * active. Their desks are excluded from the desk-picker so the coordinator
 * can't double-book them for Kiến.
 */
const BACKGROUND_ROSTER: BackgroundPerson[] = [
  {
    stt: '01',
    name: 'Trương Thị Mai',
    productName: 'iPhone 17 128GB | Đen',
    endFlow: true,
    deviceAccepted: true,
    oldDeviceCheck: OLD_DEVICE_CHECK.yes,
  },
  {
    stt: '02',
    name: 'Cao Văn Phát',
    productName: 'iPhone 17 Pro 256GB | Bạc',
    endFlow: true,
    deviceAccepted: false,
    oldDeviceCheck: OLD_DEVICE_CHECK.no,
  },
  {
    stt: '03',
    name: 'Đoàn Thị Ngọc',
    productName: 'iPhone 17 Pro Max 512GB | Titan',
    deskId: 'BK5',
    oldDeviceCheck: OLD_DEVICE_CHECK.no,
  },
  {
    stt: '04',
    name: 'Huỳnh Văn Hải',
    productName: 'iPhone Air 256GB | Trắng',
    fromCluster: 'consult',
    oldDeviceCheck: OLD_DEVICE_CHECK.later,
  },
  {
    stt: '05',
    name: 'Lương Thị Thu',
    productName: 'iPhone 17 Pro 512GB | Xanh',
    deskId: 'TV8',
    oldDeviceCheck: OLD_DEVICE_CHECK.no,
  },
  {
    stt: '06',
    name: 'Nguyễn Đức Anh',
    productName: 'iPhone 17 256GB | Cam',
    deskId: 'TV14',
    oldDeviceCheck: OLD_DEVICE_CHECK.later,
  },
  {
    stt: '07',
    name: 'Phạm Thị Yến',
    productName: 'iPhone 17 Pro Max 1TB | Đen',
    deskId: 'TC6',
    deviceAccepted: true,
    oldDeviceCheck: OLD_DEVICE_CHECK.yes,
  },
];

/** Desks background customers already occupy — the desk-picker hides these. */
export const BACKGROUND_OCCUPIED_DESK_IDS = new Set(
  BACKGROUND_ROSTER.filter((p): p is BackgroundPerson & { deskId: string } => Boolean(p.deskId)).map((p) => p.deskId),
);

export interface DemoBoardState {
  desks: DeskData[];
  waitingCheckin: WaitingCustomer[];
  waitingDispatch: WaitingCustomer[];
  endFlow: WaitingCustomer[];
  summary: DashboardSummary;
}

/**
 * Synthetic board for the current node — every desk starts empty/available
 * (no mock data); only the desk/zone the current node targets is populated,
 * using the customer profile as edited so far by scenario choices. A `cluster`
 * node's *specific* desk comes from `pickedDeskId` (the coordinator's last pick),
 * not from the node itself. `node === null` (demo not started) → an empty board.
 */
export function buildDemoBoard(
  node: DemoNode | null,
  overrides: CustomerEffects = {},
  pickedDeskId: string | null = null,
): DemoBoardState {
  const customer: DeskCustomer = { ...DEMO_CUSTOMER_BASE, ...overrides };

  const desks: DeskData[] = ALL_POSITIONS.map((pos) => ({ ...pos }));
  const waitingCheckin: WaitingCustomer[] = [];
  const waitingDispatch: WaitingCustomer[] = [];
  const endFlow: WaitingCustomer[] = [];

  // Background: STT 01–07, already checked in and dispatched before Kiến (STT
  // 08) arrives — populated first so Kiến's own assignment below always wins
  // if a desk pick ever collides (shouldn't happen, the picker excludes these).
  if (node) {
    for (const p of BACKGROUND_ROSTER) {
      const bg: DeskCustomer = {
        stt: p.stt,
        name: p.name,
        productName: p.productName,
        deviceAccepted: p.deviceAccepted,
        oldDeviceCheck: p.oldDeviceCheck,
      };
      if (p.endFlow) {
        endFlow.push({ ...bg, doneInFlow: 'End flow' });
      } else if (p.fromCluster) {
        waitingDispatch.push({ ...bg, fromCluster: p.fromCluster, doneInFlow: STAGE_LABEL[p.fromCluster] });
      } else if (p.deskId) {
        const i = desks.findIndex((d) => d.id === p.deskId);
        if (i >= 0) {
          desks[i] = {
            ...desks[i],
            staffName: `NV ${p.deskId}`,
            isOccupied: true,
            hasData: true,
            currentStatus: 'Đang tư vấn',
            received: 1,
            completed: 0,
            waiting: 0,
            customerSTT: bg.stt,
            customerName: bg.name,
            productName: bg.productName ?? null,
            paymentNote: null,
            deviceAccepted: null,
            receivedCustomers: [bg],
          };
        }
      }
    }
  }

  const activeDeskId = node?.cluster ? pickedDeskId : null;

  if (node?.zone === 'checkin') {
    waitingCheckin.push({ ...customer });
  } else if (node?.zone === 'dispatch' && node.fromCluster) {
    waitingDispatch.push({ ...customer, fromCluster: node.fromCluster, doneInFlow: STAGE_LABEL[node.fromCluster] });
  } else if (activeDeskId) {
    const i = desks.findIndex((d) => d.id === activeDeskId);
    if (i >= 0) {
      desks[i] = {
        ...desks[i],
        staffName: `NV ${activeDeskId}`,
        isOccupied: true,
        hasData: true,
        currentStatus: 'Đang tư vấn',
        received: 1,
        completed: 0,
        waiting: 0,
        customerSTT: customer.stt,
        customerName: customer.name,
        productName: customer.productName ?? null,
        paymentNote: customer.paymentNote ?? null,
        deviceAccepted: customer.deviceAccepted ?? null,
        receivedCustomers: [{ ...customer }],
      };
    }
  } else if (node?.endFlow) {
    endFlow.push({ ...customer, doneInFlow: 'End flow' });
  }

  // 7 background + Kiến himself, once he's checked in (i.e. whenever a node is showing).
  const summary = computeSummary(desks, { totalRegistered: 20, checkedIn: node ? 8 : 0 });

  return { desks, waitingCheckin, waitingDispatch, endFlow, summary };
}

type Phase = 'idle' | 'active';

interface NavState {
  currentId: string;
  history: string[];
}

const IDLE_NAV: NavState = { currentId: START_NODE_ID, history: [] };

/** Drives manual, branching playback: which node is showing, advanced by the presenter. */
export function useDemoJourney(nodes: Record<string, DemoNode> = DEMO_NODES) {
  const [nav, setNav] = useState<NavState>(IDLE_NAV);
  const [phase, setPhase] = useState<Phase>('idle');
  const [overrides, setOverrides] = useState<CustomerEffects>({});
  const [pickedDeskId, setPickedDeskId] = useState<string | null>(null);

  const start = useCallback(() => {
    setNav(IDLE_NAV);
    setOverrides({});
    setPickedDeskId(null);
    setPhase('active');
  }, []);

  const stop = useCallback(() => {
    setPhase('idle');
    setNav(IDLE_NAV);
    setOverrides({});
    setPickedDeskId(null);
  }, []);

  // Applies the destination node's own `effects` (if any) plus, for a choice, that
  // choice's edge-level effects — see the `DemoNode.effects` doc comment for why both exist.
  const goTo = useCallback(
    (nextId: string, edgeEffects?: CustomerEffects) => {
      setNav((n) => ({ currentId: nextId, history: [...n.history, n.currentId] }));
      const nodeEffects = nodes[nextId]?.effects;
      if (nodeEffects || edgeEffects) {
        setOverrides((o) => ({ ...o, ...nodeEffects, ...edgeEffects }));
      }
    },
    [nodes],
  );

  const next = useCallback(() => {
    const current = nodes[nav.currentId];
    if (current?.next) goTo(current.next);
  }, [nodes, nav.currentId, goTo]);

  const choose = useCallback(
    (choice: DemoChoice) => {
      goTo(choice.next, choice.effects);
    },
    [goTo],
  );

  const pickDesk = useCallback(
    (deskId: string) => {
      const current = nodes[nav.currentId];
      if (!current?.pickCluster || !current.next) return;
      goTo(current.next);
      setPickedDeskId(deskId);
    },
    [nodes, nav.currentId, goTo],
  );

  const prev = useCallback(() => {
    setNav((n) => {
      if (n.history.length === 0) return n;
      return { currentId: n.history[n.history.length - 1], history: n.history.slice(0, -1) };
    });
  }, []);

  const rawNode = phase === 'idle' ? null : (nodes[nav.currentId] ?? null);

  // A "cluster" node's x/y is wherever the coordinator actually picked, not the fallback baked into the node.
  const node = useMemo(() => {
    if (!rawNode?.cluster || !pickedDeskId) return rawNode;
    const pos = ALL_POSITIONS.find((p) => p.id === pickedDeskId);
    return pos ? { ...rawNode, x: pos.x, y: pos.y } : rawNode;
  }, [rawNode, pickedDeskId]);

  return {
    phase,
    node,
    overrides,
    pickedDeskId,
    isActive: phase === 'active',
    isFirst: nav.history.length === 0,
    isTerminal: Boolean(node && !node.next && !node.choices && !node.pickCluster),
    hasChoices: Boolean(node?.choices?.length),
    hasPicker: Boolean(node?.pickCluster),
    start,
    stop,
    next,
    prev,
    choose,
    pickDesk,
  };
}

/** The animated "Nguyễn Văn Kiến" avatar — render inside the board overlay. */
export function DemoJourneyMarker({ node }: { node: DemoNode | null }) {
  if (!node) return null;
  // Zone anchors (Đã check-in / Chờ điều phối) already show Kiến as a native STT dot
  // (he's the customer WaitingZone renders there) — the marker's own circle would just
  // be a second "08" badge sitting right on top of that dot. So in a zone, skip the
  // circle/ring entirely and show only the name tag, nudged below the zone's header +
  // dot row (which sit near the top of the box) into the box's empty lower area.
  const inZone = Boolean(node.zone);
  if (inZone) {
    return (
      <div
        className="pointer-events-none absolute z-40 -translate-x-1/2 -translate-y-1/2 whitespace-nowrap rounded-full bg-neutral-900/90 px-[0.6em] py-[0.2em] text-[length:var(--label-sm-fs)] font-semibold text-white shadow"
        style={{
          left: `${node.x}%`,
          top: `${node.y + 8}%`,
          transitionProperty: 'left, top',
          transitionDuration: '900ms',
          transitionTimingFunction: 'ease-in-out',
        }}
      >
        STT 08 · Kiến
      </div>
    );
  }
  return (
    <div
      className="pointer-events-none absolute z-40 flex flex-col items-center"
      style={{
        left: `${node.x}%`,
        top: `${node.y}%`,
        transform: 'translate(-50%, calc(-100% - var(--node) * 0.6))',
        transitionProperty: 'left, top',
        transitionDuration: '900ms',
        transitionTimingFunction: 'ease-in-out',
      }}
    >
      <span className="mb-1 whitespace-nowrap rounded-full bg-neutral-900/90 px-[0.6em] py-[0.2em] text-[length:var(--label-sm-fs)] font-semibold text-white shadow">
        STT 08 · Kiến
      </span>
      <span className="relative flex h-[var(--node)] w-[var(--node)] items-center justify-center">
        <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-indigo-500 opacity-60" />
        <span className="relative inline-flex h-full w-full items-center justify-center rounded-full border-2 border-white bg-indigo-600 text-[length:var(--node-fs)] font-bold text-white shadow-lg">
          08
        </span>
      </span>
    </div>
  );
}

/** Broadcast-style caption explaining a plain node — render inside the board overlay. */
export function DemoLowerThird({ node }: { node: DemoNode | null }) {
  if (!node || node.choices || node.pickCluster) return null;
  return (
    <div
      // Remount (and replay the slide-in) on every node change via the key.
      key={node.id}
      // Anchored top-left instead of bottom-left: the strip above "Sân khấu" (and
      // left of it) is the one part of the board with nothing real underneath —
      // bottom-left runs into the Thu cũ column's lower rows or the Cổng box no
      // matter how the caption is sized. Text uses the board's own --label-fs
      // variables (not fixed Tailwind sizes) so the box's height scales with the
      // board instead of eating a bigger share of a small board than a large one.
      className="pointer-events-none absolute left-[3%] top-[1%] z-30 w-[min(320px,33%)] animate-[lower-third-in_450ms_ease-out]"
    >
      <span className="mb-1 inline-block rounded bg-indigo-600 px-[0.6em] py-[0.2em] text-[length:var(--label-sm-fs)] font-bold uppercase tracking-wide text-white shadow">
        {node.tag}
      </span>
      <div className="rounded-md bg-neutral-900/90 px-[0.7em] py-[0.4em] shadow-xl">
        <p className="text-[length:var(--label-fs)] font-bold leading-tight text-white">{node.title}</p>
        <p className="mt-[0.2em] text-[length:var(--label-sm-fs)] leading-snug text-neutral-300">{node.description}</p>
      </div>
    </div>
  );
}

/** The scenario popup for a decision node — coordinator picks how the customer routes next. */
export function DemoChoicePopup({ node, onChoose }: { node: DemoNode | null; onChoose: (choice: DemoChoice) => void }) {
  if (!node?.choices?.length) return null;
  return (
    <div className="pointer-events-auto absolute inset-0 z-40 flex items-center justify-center bg-black/10">
      <div
        key={node.id}
        className="w-[min(380px,88%)] rounded-xl border border-indigo-200 bg-white p-4 shadow-2xl animate-[lower-third-in_300ms_ease-out]"
      >
        <p className="mb-1 text-[11px] font-bold uppercase tracking-wide text-indigo-600">{node.tag}</p>
        <p className="mb-1 text-sm font-bold text-neutral-800">{node.title}</p>
        <p className="mb-3 text-xs text-neutral-500">{node.description}</p>
        <div className="flex flex-col gap-2">
          {node.choices.map((choice) => (
            <button
              key={choice.label}
              type="button"
              onClick={() => onChoose(choice)}
              className="rounded-lg border border-indigo-300 bg-indigo-50 px-3 py-2 text-left text-sm font-semibold text-indigo-700 transition hover:bg-indigo-100"
            >
              {choice.label}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

/** Rounded-square for trade-in, circle for consult/backup — echoes Desk.tsx. */
const PICKER_SHAPE: Record<ClusterKey, string> = {
  tradein: 'rounded-md',
  consult: 'rounded-full',
  backup: 'rounded-full',
};

/** The desk-picker popup — coordinator picks the exact real desk (e.g. TC3) for this stage. */
export function DemoDeskPicker({
  node,
  onPick,
  excludeDeskIds,
}: {
  node: DemoNode | null;
  onPick: (deskId: string) => void;
  /** Desks to grey out (already taken by a background customer) — see BACKGROUND_OCCUPIED_DESK_IDS. */
  excludeDeskIds?: Set<string>;
}) {
  if (!node?.pickCluster) return null;
  const cluster = node.pickCluster;
  const desks = ALL_POSITIONS.filter((p) => p.cluster === cluster);
  return (
    <div className="pointer-events-auto absolute inset-0 z-40 flex items-center justify-center bg-black/10">
      <div
        key={node.id}
        className="w-[min(440px,92%)] rounded-xl border border-indigo-200 bg-white p-4 shadow-2xl animate-[lower-third-in_300ms_ease-out]"
      >
        <p className="mb-1 text-[11px] font-bold uppercase tracking-wide text-indigo-600">{node.tag}</p>
        <p className="mb-1 text-sm font-bold text-neutral-800">{node.title}</p>
        <p className="mb-3 text-xs text-neutral-500">{node.description}</p>
        <div className="grid grid-cols-5 gap-2">
          {desks.map((d) => {
            const taken = excludeDeskIds?.has(d.id) ?? false;
            return (
              <button
                key={d.id}
                type="button"
                disabled={taken}
                onClick={() => onPick(d.id)}
                title={taken ? `${d.id} — đã có khách` : d.id}
                className={[
                  'border py-2 text-xs font-bold transition',
                  PICKER_SHAPE[cluster],
                  taken
                    ? 'cursor-not-allowed border-neutral-200 bg-neutral-100 text-neutral-400'
                    : 'border-indigo-300 bg-indigo-50 text-indigo-700 hover:bg-indigo-600 hover:text-white',
                ].join(' ')}
              >
                {d.id}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}

const navBtn =
  'flex min-h-8 items-center rounded-full border border-neutral-300 bg-white px-3 text-xs font-semibold text-neutral-600 transition hover:bg-neutral-50 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-white';
const accentBtn =
  'flex min-h-8 items-center gap-1.5 rounded-full border border-indigo-300 bg-indigo-50 px-3 text-xs font-semibold text-indigo-700 transition hover:bg-indigo-100';

/** Start / prev / next / stop controls + current-node tag — render in the toolbar row. */
export function DemoJourneyControls({ demo }: { demo: ReturnType<typeof useDemoJourney> }) {
  const { phase, node, isFirst, isTerminal, hasChoices, hasPicker, start, stop, next, prev } = demo;

  if (phase === 'idle') {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" onClick={start} className={accentBtn}>
          ▶ Demo hành trình khách
        </button>
      </div>
    );
  }

  return (
    <div className="flex flex-wrap items-center gap-2">
      <button
        type="button"
        onClick={stop}
        className="flex min-h-8 items-center gap-1.5 rounded-full border border-red-300 bg-red-50 px-3 text-xs font-semibold text-red-600 transition hover:bg-red-100"
      >
        ⏹ Kết thúc
      </button>
      <button type="button" onClick={prev} disabled={isFirst} className={navBtn}>
        ◀ Trước
      </button>
      {node && <span className="text-xs font-medium text-neutral-500">{node.tag}</span>}
      {hasChoices || hasPicker ? (
        <span className="text-xs italic text-indigo-500">Chọn phương án trong popup trên bảng</span>
      ) : isTerminal ? (
        <button type="button" onClick={start} className={accentBtn}>
          ↻ Bắt đầu lại
        </button>
      ) : (
        <button type="button" onClick={next} className={accentBtn}>
          Tiếp theo ▶
        </button>
      )}
    </div>
  );
}
