import type { Locale } from '../../shared/settings.ts';
import type { CardAction, CardActionResponse } from '../core/types.ts';
import { logDiagnostic } from '../diag/log.ts';
import { messages } from '../i18n.ts';
import { managementEn } from '../../shared/i18n/en.ts';
import { managementZhCN } from '../../shared/i18n/zh-CN.ts';
import { createBotSettingsController, type BotSettingsInspectResult, type BotSettingsSession } from '../commands/settings.ts';
import type { BotSettingsDaemonPort } from '../paseo/daemon.ts';
import { managementConfirmCard, managementDoneToast, managementListCard, managementLoadingCard, managementResultCard, type ManagementDisplay } from './management-cards.ts';
import type { ManagementContext, ManagementService } from './management.ts';

type Service = Pick<ManagementService, 'list' | 'prepare' | 'bindConfirmation' | 'confirm' | 'cancel' | 'enable'>;
type Identity = { appId: string; openId: string; verifiedAt: string } | null;
export type ManagementSettingsPort = Omit<BotSettingsDaemonPort, 'readCatalog'> & {
  inspect(appId: string, generation: string): Promise<BotSettingsInspectResult | null>;
  validateTarget(session: Pick<BotSettingsSession, 'appId' | 'agentId' | 'generation'>): boolean;
};
type Ports = { appId: string; locale: Locale; identity(): Identity; service: Service;
  send(owner: string, card: object): Promise<{ messageId: string; chatId: string }>;
  update(messageId: string, card: object): Promise<void>;
  /** 模型目录和目录预设，只用于显示；失败时列表退回原始值。 */
  display?(): Promise<ManagementDisplay>;
  settings?: ManagementSettingsPort;
  now?: () => number;
};

type Card = { owner: string; verifiedAt: string; chatId: string; kind: 'list' | 'confirmation'; token?: string; listId?: string;
  action?: 'disable' | 'delete'; name?: string };
export function createManagementHandler(ports: Ports) {
  const cards = new Map<string, Card>();
  const remember = (messageId: string, card: Card) => {
    while (cards.size >= 1000) cards.delete(cards.keys().next().value!);
    cards.set(messageId, card);
  };
  const t = ports.locale === 'en' ? managementEn : managementZhCN;
  // 打开菜单时读一次显示用的模型目录；按钮回调里只用缓存，不在 3 秒的回调时限里等守护进程。
  let display: ManagementDisplay | undefined;
  const loadDisplay = async () => {
    if (!ports.display) return;
    try { display = await ports.display(); } catch { logDiagnostic('INTERNAL', { operation: 'bot.managementDisplay' }); }
  };
  const listCard = (page: Parameters<typeof managementListCard>[1] & { rows: Parameters<typeof managementListCard>[0] }) =>
    managementListCard(page.rows, { ...page, locale: ports.locale, display });
  const denied = (): CardActionResponse => ({ toast: { type: 'error', content: t.unavailable } });
  const identityValid = (owner: string, verifiedAt?: string) => {
    const identity = ports.identity();
    return !!identity && identity.appId === ports.appId && identity.openId === owner && !!identity.verifiedAt &&
      (verifiedAt === undefined || identity.verifiedAt === verifiedAt);
  };
  const context = (ownerOpenId: string, chatId: string, messageId: string, verifiedAt: string): ManagementContext =>
    ({ managerAppId: ports.appId, ownerOpenId, chatId, messageId, privateChat: true, verifiedAt });
  const settingsController = ports.settings ? createBotSettingsController({
    locale: () => ports.locale,
    now: ports.now,
    isAuthorized: (owner, verifiedAt) => identityValid(owner, verifiedAt),
    deniedToast: () => t.unavailable,
    validateTarget: session => ports.settings!.validateTarget(session),
    applyPort: ports.settings,
    onUpdated: async session => {
      if (!session.listMessageId || !session.verifiedAt) return;
      try {
        const page = await ports.service.list(context(session.ownerOpenId, session.chatId, session.listMessageId, session.verifiedAt));
        if (!identityValid(session.ownerOpenId, session.verifiedAt)) return;
        await ports.update(session.listMessageId, listCard(page));
      } catch {
        logDiagnostic('INTERNAL', { operation: 'bot.managementRefresh' });
      }
    },
  }) : undefined;
  async function menu(event: { eventKey: string; operatorOpenId: string }) {
    if (event.eventKey !== 'list_bots' || !identityValid(event.operatorOpenId)) return;
    const verifiedAt = ports.identity()!.verifiedAt;
    const delivery = await ports.send(event.operatorOpenId, managementLoadingCard(ports.locale));
    if (!delivery.messageId || !delivery.chatId || !identityValid(event.operatorOpenId, verifiedAt)) throw new Error('List delivery unavailable');
    const ctx = context(event.operatorOpenId, delivery.chatId, delivery.messageId, verifiedAt);
    const [page] = await Promise.all([ports.service.list(ctx), loadDisplay()]);
    if (!identityValid(event.operatorOpenId, verifiedAt)) throw new Error('Identity changed');
    await ports.update(delivery.messageId, listCard(page));
    if (!identityValid(event.operatorOpenId, verifiedAt)) throw new Error('Identity changed');
    remember(delivery.messageId, { owner: event.operatorOpenId, verifiedAt, chatId: delivery.chatId, kind: 'list' });
  }
  async function action(input: CardAction): Promise<CardActionResponse> {
    if (settingsController?.isBotSettingsAction(input.value)) {
      try {
        return await settingsController.handleAction(input) ?? denied();
      } catch {
        logDiagnostic('INTERNAL', { operation: 'bot.managementSettings' });
        return denied();
      }
    }
    const card = cards.get(input.messageId);
    if (!card || card.owner !== input.operatorOpenId || card.chatId !== input.chatId || !identityValid(card.owner, card.verifiedAt) ||
        !input.value || typeof input.value !== 'object' || Array.isArray(input.value)) return denied();
    const value = input.value as Record<string, unknown>;
    const ctx = context(card.owner, card.chatId, input.messageId, card.verifiedAt);
    try {
      if (card.kind === 'confirmation' && (value.action === 'confirm' || value.action === 'cancel') && value.token === card.token) {
        if (value.action === 'confirm') await ports.service.confirm(ctx, card.token!);
        else await ports.service.cancel(ctx, card.token!);
        // 等待 confirm / cancel 期间主人身份可能已变（和刷新列表时同一条规则）：不再给结果卡。
        if (!identityValid(card.owner, card.verifiedAt)) return denied();
        if (value.action === 'cancel') {
          return { card: { type: 'raw', data: managementResultCard({ action: 'cancel', name: card.name ?? '', locale: ports.locale }) },
            toast: { type: 'info', content: t.doneCancel } };
        }
        const done = card.action ? { card: { type: 'raw' as const, data: managementResultCard({ action: card.action, name: card.name ?? '', locale: ports.locale }) } } : {};
        const doneToast = card.action ? managementDoneToast(card.action, card.name ?? '', ports.locale) : t.done;
        if (card.listId) {
          try {
            const page = await ports.service.list(context(card.owner, card.chatId, card.listId, card.verifiedAt));
            if (!identityValid(card.owner, card.verifiedAt)) return denied();
            await ports.update(card.listId, listCard(page));
          } catch {
            logDiagnostic('INTERNAL', { operation: 'bot.managementRefresh' });
            return { ...done, toast: { type: 'info', content: t.doneRefresh } };
          }
        }
        return { ...done, toast: { type: 'info', content: doneToast } };
      }
      if (card.kind !== 'list') return denied();
      if (value.action === 'page' && typeof value.token === 'string') {
        const page = await ports.service.list(ctx, value.token);
        if (!identityValid(card.owner, card.verifiedAt)) return denied();
        return { card: { type: 'raw', data: listCard(page) } };
      }
      if (typeof value.appId !== 'string' || !value.appId || typeof value.generation !== 'string' || !value.generation) return denied();
      if (value.action === 'enable') {
        await ports.service.enable(ctx, value.appId, value.generation);
        try {
          const page = await ports.service.list(ctx);
          if (!identityValid(card.owner, card.verifiedAt)) return denied();
          const data = listCard(page);
          await ports.update(input.messageId, data);
          if (!identityValid(card.owner, card.verifiedAt)) return denied();
          return { card: { type: 'raw', data }, toast: { type: 'info', content: t.enabled } };
        } catch { logDiagnostic('INTERNAL', { operation: 'bot.managementRefresh' }); return { toast: { type: 'info', content: t.enabledRefresh } }; }
      }
      const selected = value.action === 'more' ? input.option : value.action;
      if (selected === 'settings') {
        if (!ports.settings || !settingsController) return denied();
        let page = await ports.service.list(ctx);
        let row = page.rows.find(item => item.appId === value.appId && item.generation === value.generation);
        while (!row && page.nextToken) { page = await ports.service.list(ctx, page.nextToken); row = page.rows.find(item => item.appId === value.appId && item.generation === value.generation); }
        if (!row || row.status !== 'online') return denied();
        const inspected = await ports.settings.inspect(value.appId, value.generation);
        if (!inspected || !identityValid(card.owner, card.verifiedAt)) return denied();
        const sent = await ports.send(card.owner, settingsController.buildCard(inspected));
        if (!identityValid(card.owner, card.verifiedAt) || sent.chatId !== card.chatId || !sent.messageId) throw new Error('Settings delivery unavailable');
        settingsController.remember(sent.messageId, {
          appId: inspected.appId,
          agentId: inspected.agentId,
          name: inspected.name,
          ownerOpenId: card.owner,
          chatId: card.chatId,
          verifiedAt: card.verifiedAt,
          generation: inspected.generation,
          provider: inspected.provider,
          current: inspected.current,
          listMessageId: input.messageId,
        });
        return { toast: { type: 'info', content: messages(ports.locale).botSettingsOpened } };
      }
      if (selected !== 'disable' && selected !== 'delete') return denied();
      // Resolve the name from an authorized page, never from button data.
      let page = await ports.service.list(ctx);
      let row = page.rows.find(item => item.appId === value.appId && item.generation === value.generation);
      while (!row && page.nextToken) { page = await ports.service.list(ctx, page.nextToken); row = page.rows.find(item => item.appId === value.appId && item.generation === value.generation); }
      if (!row) return denied();
      const prepared = await ports.service.prepare(ctx, selected, value.appId, value.generation);
      if (!identityValid(card.owner, card.verifiedAt)) return denied();
      const confirmation = await ports.send(card.owner, managementConfirmCard({ action: selected, token: prepared.token, name: row.name, locale: ports.locale,
        inFlightCount: prepared.inFlightCount, cwd: row.cwd }));
      if (!identityValid(card.owner, card.verifiedAt) || confirmation.chatId !== card.chatId || !confirmation.messageId) throw new Error('Confirmation delivery unavailable');
      await ports.service.bindConfirmation(ctx, prepared.token, confirmation.messageId);
      if (!identityValid(card.owner, card.verifiedAt)) return denied();
      remember(confirmation.messageId, { ...card, kind: 'confirmation', token: prepared.token, listId: input.messageId, action: selected, name: row.name });
      return { toast: { type: 'info', content: t.confirmNewCard } };
    } catch { logDiagnostic('INTERNAL', { operation: 'bot.managementAction' }); return denied(); }
  }
  return { menu, action, owns: (id: string) => cards.has(id) || settingsController?.owns(id) === true };
}
