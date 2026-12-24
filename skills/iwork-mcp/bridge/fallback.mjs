// Stand-in tool list and instructions, served only while the app's MCP server
// is unreachable. As soon as the app answers, the bridge relays the app's own
// tools and instructions and tells the client the tool list changed.
// The wording here is our own; the app's texts are never copied into the bundle.

export function fallbackTools(app) {
  const n = app.name;
  const windowId = {
    type: 'string',
    description: 'Which open window to act on, from list_windows. Omit only when a single window is open.',
  };
  return [
    {
      name: 'hello',
      description: `Checks the connection to ${n}.`,
      inputSchema: {
        type: 'object',
        properties: { name: { type: 'string', description: 'Name to greet' } },
        required: ['name'],
      },
    },
    {
      name: 'execute_javascript',
      description: `Runs JavaScript against the open ${n} ${app.document}. Call list_functions and list_windows first.`,
      inputSchema: {
        type: 'object',
        properties: {
          code: { type: 'string', description: `JavaScript code to run in ${n}.` },
          windowId,
        },
        required: ['code'],
      },
    },
    {
      name: 'list_functions',
      description: `Lists the JavaScript API available to execute_javascript in ${n}, with ${n}'s usage guide.`,
      inputSchema: { type: 'object' },
    },
    {
      name: 'get_current_view',
      description: `Returns what is visible and selected in an open ${n} window.`,
      inputSchema: { type: 'object', properties: { windowId } },
    },
    {
      name: 'attach_media',
      description: `Makes a local image, video, or audio file available to ${n} and returns an id to use from execute_javascript.`,
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Absolute path to the media file.' },
          data: { type: 'string', description: "The file's bytes, Base64-encoded. Requires fileName." },
          fileName: { type: 'string', description: "The file's name, including its extension." },
        },
      },
    },
    {
      name: 'list_windows',
      description: `Lists the open ${n} document windows with their windowId handles.`,
      inputSchema: { type: 'object' },
    },
  ];
}

export function notReachableText(app, url, { launched = false } = {}) {
  const lines = [
    `${app.name} is not reachable at ${url}.`,
    launched
      ? `The bridge tried to open ${app.name}, but its MCP server did not start.`
      : `${app.name} is probably not running.`,
    'Ask the user to:',
    `1. Open ${app.name} (the Apple Creator Studio edition).`,
    `2. Make sure the MCP server is turned on in ${app.name}'s settings.`,
    `3. Open the ${app.document} to work on.`,
    'Then call the tool again.',
  ];
  return lines.join('\n');
}

export function approvalPendingText(app, clientName) {
  return [
    `${app.name} is waiting for the user to approve this connection.`,
    `A dialog in ${app.name} asks whether to allow "${clientName}" to use MCP in ${app.name}.`,
    `Ask the user to switch to ${app.name} and click Allow, then call the tool again.`,
  ].join('\n');
}

export function initRefusedText(app, clientName, reason) {
  return [
    `${app.name} did not accept the connection (${reason}).`,
    `If the user clicked "Don't Allow" in ${app.name}'s dialog for "${clientName}", calling a tool again shows the dialog again; ask them to click Allow.`,
    `Otherwise, check that the MCP server is turned on in ${app.name}'s settings.`,
  ].join('\n');
}

export function fallbackInstructions(app, url) {
  return [
    `This server controls a live ${app.name} ${app.document} through ${app.name}'s built-in MCP server.`,
    '',
    `${app.name} was not ready when this connection started (it was closed, or its approval dialog was still open), so ${app.name}'s own usage guide could not be loaded yet.`,
    `Before anything else, call list_functions. Once ${app.name} is ready, its result includes ${app.name}'s full usage guide; read and follow it.`,
    `If a tool reports that ${app.name} is not reachable, ask the user to open ${app.name}, turn on its MCP server in settings, and open the ${app.document}.`,
    `If a tool reports that ${app.name} is waiting for approval, ask the user to click Allow in ${app.name}'s dialog.`,
    '',
    `(MCP endpoint: ${url})`,
  ].join('\n');
}
