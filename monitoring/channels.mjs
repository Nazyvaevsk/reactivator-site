import { cronitor } from './cronitor.mjs';

// No caller-supplied URLs, headers, error bodies or application text.
export const components = {
  logs: 'Журналы Timeweb',
  telegram: 'Бот оповещений Telegram',
  // Persisted v2 discriminator. Keep old states and queued items readable.
  healthchecks: 'HTTP-канал Cronitor',
  site: 'Сайт',
  bot: 'Бот заявок',
  chat: 'Чат владельца',
  r2: 'Хранилище документов',
};

const omsk = new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'Asia/Omsk', dateStyle: 'short', timeStyle: 'medium',
});

function render(item) {
  const text = ['Reactivator · ' + item.id, 'Обнаружено ' + omsk.format(item.at) + ' (Омск)'];
  if (item.type === 'commercial') {
    const [messages, photos, incomplete, errors] = item.counts;
    text.push('Требуется проверка заявок.');
    if (messages) text.push('Доставка текста не подтверждена — ' + messages);
    if (photos) text.push('Возможна частичная доставка фотографий — ' + photos);
    if (incomplete) text.push('Запросы без результата — ' + incomplete);
    if (errors) text.push('Ошибки обработки — ' + errors);
    text.push('Проверьте чат вручную. Автоматической повторной отправки нет.');
  } else if (item.type === 'healthchecks') {
    text.push(item.down ? 'Сбой отправки HTTP-сигналов Cronitor. Проверьте соединение и настройки.'
      : 'Cronitor снова отвечает HTTP 200. Регистрация событий и доставка писем не проверены.');
  } else {
    text.push(components[item.type] + (item.down ? ' — подтверждён сбой.' : ' — работа восстановлена.'));
    if (!item.down) text.push('Ранее неподтверждённые заявки требуют отдельной проверки.');
  }
  return text.join('\n');
}

async function boundedText(response, limit) {
  let size = 0;
  const chunks = [];
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > limit) throw new Error('limit');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

const options = () => ({ method: 'POST', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(5000) });

export function channels(transport) {
  const token = process.env.MONITOR_TELEGRAM_TOKEN?.trim();
  const chat = process.env.MONITOR_CHAT_ID?.trim();
  const ready = /^\d+:[\w-]+$/.test(token ?? '') && /^-?\d+$/.test(chat ?? '');
  async function telegram(item) {
    if (!ready) return 'rejected';
    try {
      const method = item ? 'sendMessage' : 'getMe';
      const response = await transport('https://api.telegram.org/bot' + token + '/' + method, {
        ...options(), headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(item ? { chat_id: chat, text: render(item) } : {}),
      });
      const data = JSON.parse(await boundedText(response, 32768));
      if (response.ok && data?.ok === true && (item ? Number.isInteger(data.result?.message_id)
        : data.result?.is_bot === true)) return 'accepted';
      if (data?.ok === false && response.status >= 400 && response.status < 500) return 'rejected';
    } catch { /* The remote side might have accepted the POST. */ }
    return 'unknown';
  }

  return { telegram, ping: cronitor(transport) };
}
