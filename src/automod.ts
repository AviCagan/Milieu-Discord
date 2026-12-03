import {
  AutoModerationActionType,
  AutoModerationRuleEventType,
  AutoModerationRuleTriggerType,
  type Guild,
} from 'discord.js';

/**
 * Block any typed character before it posts. A voice note has no text, so it should pass,
 * but Discord does not document that, which is why the phone test checks it.
 * AutoMod never applies to administrators, so test it with an ordinary account.
 */
export async function enableTextBlock(guild: Guild): Promise<string> {
  const rule = await guild.autoModerationRules.create({
    name: 'Pods: voice notes only',
    eventType: AutoModerationRuleEventType.MessageSend,
    triggerType: AutoModerationRuleTriggerType.Keyword,
    triggerMetadata: { regexPatterns: ['\\S'] },
    actions: [
      {
        type: AutoModerationActionType.BlockMessage,
        metadata: { customMessage: 'This pod is voice notes only.' },
      },
    ],
    enabled: true,
    reason: 'Pilot test: block typed text in pods',
  });
  return rule.id;
}

export async function disableTextBlock(guild: Guild, ruleId: string): Promise<void> {
  await guild.autoModerationRules.delete(ruleId, 'Pilot test: text block turned off').catch(() => undefined);
}
