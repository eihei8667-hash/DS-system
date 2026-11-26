function callsByName(text, words) {
  const normalized = text.normalize('NFKC').trimStart();
  return words.some(word => [word.normalize('NFKC'), '@' + word.normalize('NFKC')].some(prefix => {
    return normalized.startsWith(prefix) && (!normalized[prefix.length] ||
      /[\s,，.!！？?。:：、]/u.test(normalized[prefix.length]));
  }));
}

export function callsForReply(event, { personalChats, quotedBotMessage }) {
  if (event.observe === true) return false;
  if (event.platform === 'qq' && event.conversationId.startsWith('group:')) {
    return event.mentioned === true || quotedBotMessage(event);
  }
  if (event.platform === 'wechat-personal' && event.chatKind === 'group') {
    return callsByName(event.text, personalChats.get(event.conversationId) ?? []);
  }
  return true;
}
