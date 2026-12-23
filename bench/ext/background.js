chrome.offscreen.createDocument({
  url: 'offscreen.html',
  reasons: ['USER_MEDIA'],
  justification: 'Run the WebNN benchmark where the extension will run inference.',
});
