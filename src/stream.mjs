// OpenAI clients may close the HTTP body as soon as they see [DONE]. Keep
// that event for res.end(), after backend EOF and validation, so a completed
// turn never looks like an in-flight cancellation to the controller.
export async function relayStream(body, write, firstOutput) {
  const decoder = new TextDecoder();
  let pending = '', done = false, started = false, finish, usage, backendId;
  for await (const chunk of body) {
    pending += decoder.decode(chunk, { stream: true });
    const lines = pending.split('\n');
    pending = lines.pop();
    let forward = '';
    for (const line of lines) {
      if (done) continue;
      const value = line.startsWith('data:') && line.slice(5).trim();
      if (value === '[DONE]') {
        done = true;
        continue;
      }
      if (value) {
        const event = JSON.parse(value);
        if (event.error) throw new Error(event.error.message || 'Backend stream error');
        finish = event.choices?.find(choice => choice.finish_reason)?.finish_reason ?? finish;
        usage = event.usage ?? usage;
        backendId = event.id ?? backendId;
        const delta = event.choices?.[0]?.delta;
        if (!started && (delta?.content || delta?.reasoning_content || delta?.tool_calls?.length)) {
          started = true;
          firstOutput();
        }
      }
      forward += line + '\n';
    }
    if (forward) await write(forward);
  }
  if (!done || !finish) throw new Error('后端输出流未正常结束');
  return { backendId, finish, usage, terminal: 'data: [DONE]\n\n' };
}
