
const DOWNLOAD_IDS_KEY = "videoDownloaderDownloadIds";
const DOWNLOAD_RETRY_KEY = "videoDownloaderRetryInfo";

function isYouTubeHost(hostname) {
  const host = hostname.toLowerCase();

  return (
    host === "youtube.com" ||
    host.endsWith(".youtube.com") ||
    host === "youtu.be" ||
    host === "youtube-nocookie.com" ||
    host.endsWith(".youtube-nocookie.com")
  );
}

function sendToPopup(message) {
  // The popup may be closed. That is normal.
  chrome.runtime.sendMessage(message).catch(() => {});
}


async function ensureOffscreenDocument() {
  const url = chrome.runtime.getURL("offscreen.html");

  const contexts = await chrome.runtime.getContexts({
    contextTypes: ["OFFSCREEN_DOCUMENT"],
    documentUrls: [url]
  });

  if (contexts.length === 0) {
    await chrome.offscreen.createDocument({
      url: "offscreen.html",
      reasons: ["BLOBS"],
      justification: "Assemble authorized, unencrypted HLS video segments into a downloadable file."
    });
  }
}


async function getTrackedIds() {
  const result = await chrome.storage.local.get(DOWNLOAD_IDS_KEY);
  return result[DOWNLOAD_IDS_KEY] || [];
}

async function saveTrackedId(id) {
  const ids = await getTrackedIds();

  if (!ids.includes(id)) {
    ids.push(id);
    await chrome.storage.local.set({
      [DOWNLOAD_IDS_KEY]: ids
    });
  }
}

function getSuggestedFilename(url) {
  try {
    const pathname = new URL(url).pathname;
    const encodedName = pathname.split("/").pop() || "video";

    let filename;

    try {
      filename = decodeURIComponent(encodedName);
    } catch {
      filename = encodedName;
    }

    // Prevent directory paths and invalid control characters.
    filename = filename
      .split(/[\\/]/)
      .pop()
      .replace(/[\x00-\x1f]/g, "")
      .trim();

    return filename || "video";
  } catch {
    return "video";
  }
}

function isWebpageUrl(url) {
  try {
    const pathname = new URL(url).pathname.toLowerCase();

    return pathname.endsWith(".htm") ||
           pathname.endsWith(".html");
  } catch {
    return false;
  }
}

async function saveRetryInfo(id, url, filename = "") {
  const stored = await chrome.storage.local.get(DOWNLOAD_RETRY_KEY);

  const retryInfo = stored[DOWNLOAD_RETRY_KEY] || {};

  retryInfo[id] = {
    url,
    filename
  };

  await chrome.storage.local.set({
    [DOWNLOAD_RETRY_KEY]: retryInfo
  });
}

function summarizeDownload(item) {
  const total = item.totalBytes ?? -1;
  const received = item.bytesReceived ?? 0;

  let progress = null;

  if (total > 0) {
    progress = Math.min(
      100,
      Math.round((received / total) * 100)
    );
  }

  return {
    id: item.id,
    filename: item.filename || "Video download",
    url: item.url,
    state: item.state,
    paused: Boolean(item.paused),
    canResume: Boolean(item.canResume),
    bytesReceived: received,
    totalBytes: total,
    progress,
    error: item.error || "",
    startTime: item.startTime || "",
    endTime: item.endTime || "",
    mime: item.mime || "",
    danger: item.danger || "safe"
  };
}

async function reconcileTrackedDownloads() {
  try {
    const ids = await getTrackedIds();

    if (ids.length === 0) {
      return;
    }

    // Ask Chrome for its actual download records.
    const chromeDownloads = await chrome.downloads.search({});

    const existingIds = new Set(
      chromeDownloads.map(item => item.id)
    );

    // Keep only downloads that still exist in Chrome history.
    const validIds = ids.filter(id => existingIds.has(id));

    // Remove duplicate IDs too.
    const uniqueValidIds = [...new Set(validIds)];

    if (uniqueValidIds.length !== ids.length) {
      await chrome.storage.local.set({
        [DOWNLOAD_IDS_KEY]: uniqueValidIds
      });
    }

    // Remove retry metadata belonging to deleted downloads.
    const stored = await chrome.storage.local.get(DOWNLOAD_RETRY_KEY);
    const retryInfo = stored[DOWNLOAD_RETRY_KEY] || {};

    let changed = false;

    for (const id of Object.keys(retryInfo)) {
      if (!existingIds.has(Number(id))) {
        delete retryInfo[id];
        changed = true;
      }
    }

    if (changed) {
      await chrome.storage.local.set({
        [DOWNLOAD_RETRY_KEY]: retryInfo
      });
    }

    console.log(
      `Download recovery complete. ${uniqueValidIds.length} tracked downloads found.`
    );

    await refreshPopup();

  } catch (error) {
    console.error("Download recovery failed:", error);
  }
}

async function getTrackedDownloads() {
  const ids = await getTrackedIds();

  if (ids.length === 0) {
    return [];
  }

  // Query Chrome's actual download records.
  const items = await chrome.downloads.search({});

  return items
    .filter(item => ids.includes(item.id))
    .map(summarizeDownload)
    .sort((a, b) => {
      return (b.id || 0) - (a.id || 0);
    });
}

async function refreshPopup() {
  try {
    const downloads = await getTrackedDownloads();

    sendToPopup({
      action: "DOWNLOADS_UPDATED",
      downloads
    });
  } catch (error) {
    console.error("Could not refresh downloads:", error);
  }
}

// Recover tracked downloads when Chrome starts.
chrome.runtime.onStartup.addListener(() => {
  reconcileTrackedDownloads();
});

// Also reconcile after installation or extension updates.
chrome.runtime.onInstalled.addListener(() => {
  reconcileTrackedDownloads();
});

chrome.downloads.onChanged.addListener(() => {
  // Chrome provides the changed fields in the event.
  // Re-query the record so the popup receives a complete snapshot.
  refreshPopup();
});

chrome.downloads.onErased.addListener(async (downloadId) => {
  try {
    const ids = await getTrackedIds();

    const updatedIds = ids.filter(id => id !== downloadId);

    await chrome.storage.local.set({
      [DOWNLOAD_IDS_KEY]: updatedIds
    });

    const stored = await chrome.storage.local.get(DOWNLOAD_RETRY_KEY);
    const retryInfo = stored[DOWNLOAD_RETRY_KEY] || {};

    delete retryInfo[downloadId];

    await chrome.storage.local.set({
      [DOWNLOAD_RETRY_KEY]: retryInfo
    });

    await refreshPopup();

  } catch (error) {
    console.error("Could not clean erased download:", error);
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message?.action) {
    return;
  }

  if (message.action === "GET_DOWNLOADS") {
    getTrackedDownloads()
      .then(downloads => sendResponse({
        ok: true,
        downloads
      }))
      .catch(error => sendResponse({
        ok: false,
        error: error.message || "Could not load download history."
      }));

    return true;
  }

  
  if (message.action === "DOWNLOAD_HLS") {
    (async () => {
      let mediaUrl;
      let pageUrl;
      let blobUrl;

      try {
        mediaUrl = new URL(message.url);
        pageUrl = new URL(message.pageUrl);

        if (
          !["http:", "https:"].includes(mediaUrl.protocol) ||
          !["http:", "https:"].includes(pageUrl.protocol)
        ) {
          throw new Error("Only HTTP and HTTPS streams are supported.");
        }

        if (
          isYouTubeHost(mediaUrl.hostname) ||
          isYouTubeHost(pageUrl.hostname)
        ) {
          throw new Error("YouTube downloads are not supported.");
        }

        if (!/\.m3u8$/i.test(mediaUrl.pathname)) {
          throw new Error("The resource is not an HLS playlist.");
        }

        const originPermission = {
          origins: [`${mediaUrl.origin}/*`]
        };

        if (!await chrome.permissions.contains(originPermission)) {
          throw new Error(
            "Permission for this media origin has not been granted."
          );
        }

        await ensureOffscreenDocument();

        const result = await chrome.runtime.sendMessage({
          action: "PROCESS_HLS",
          url: mediaUrl.href
        });

        if (!result?.ok) {
          throw new Error(result?.error || "Could not process HLS.");
        }

        blobUrl = result.blobUrl;

        const filename = result.filename || "video-stream.ts";

        const id = await chrome.downloads.download({
          url: blobUrl,
          filename,
          saveAs: true
        });

        await saveTrackedId(id);

        // Store the original playlist information, not the temporary Blob URL.
        await saveRetryInfo(id, mediaUrl.href, filename);

        const stored = await chrome.storage.local.get(DOWNLOAD_RETRY_KEY);
        const retryInfo = stored[DOWNLOAD_RETRY_KEY] || {};

        retryInfo[id] = {
          url: mediaUrl.href,
          filename,
          pageUrl: pageUrl.href,
          type: "hls"
        };

        await chrome.storage.local.set({
          [DOWNLOAD_RETRY_KEY]: retryInfo
        });

        sendResponse({
          ok: true,
          downloadId: id
        });

        await refreshPopup();
      } catch (error) {
        sendResponse({
          ok: false,
          error: error.message || "HLS download failed."
        });
      } finally {
        // Give Chrome time to consume the blob URL before releasing it.
        if (blobUrl) {
          setTimeout(() => {
            chrome.runtime.sendMessage({
              action: "RELEASE_HLS_BLOB",
              blobUrl
            }).catch(() => {});
          }, 120000);
        }
      }
    })();

    return true;
  
  }


  if (message.action === "DOWNLOAD_VIDEO") {
    (async () => {
      let mediaUrl;
      let pageUrl;

      try {
        mediaUrl = new URL(message.url);
        pageUrl = new URL(message.pageUrl);
      } catch {
        throw new Error("Invalid media or page URL.");
      }

      if (
        !["http:", "https:"].includes(mediaUrl.protocol) ||
        !["http:", "https:"].includes(pageUrl.protocol)
      ) {
        throw new Error("Only HTTP and HTTPS URLs are supported.");
      }

      // Preserve the existing YouTube restriction.
      if (
        isYouTubeHost(pageUrl.hostname) ||
        isYouTubeHost(mediaUrl.hostname)
      ) {
        throw new Error(
          "Downloads from YouTube are not supported. Use its official download options."
        );
      }

      if (isWebpageUrl(mediaUrl.href)) {
  throw new Error(
    "This is a webpage, not a direct video file. HTML downloads are not supported."
  );
}

      if (/\.(m3u8|mpd)$/i.test(mediaUrl.pathname)) {
        throw new Error(
          "Streaming manifests cannot be downloaded as direct video files."
        );
      }

      const id = await chrome.downloads.download({
        url: mediaUrl.href,
        saveAs: true
      });

      await saveTrackedId(id);

      await saveRetryInfo(
        id,
        mediaUrl.href,
        getSuggestedFilename(mediaUrl.href)
      );

      async function getRetryInfo(id) {
        const stored = await chrome.storage.local.get(DOWNLOAD_RETRY_KEY);
        const retryInfo = stored[DOWNLOAD_RETRY_KEY] || {};

        return retryInfo[id] || null;
      }

      sendResponse({
        ok: true,
        downloadId: id
      });

      await refreshPopup();
    })().catch(error => {
      sendResponse({
        ok: false,
        error: error.message || "Could not start download."
      });
    });

    return true;
  }

 
if (message.action === "CANCEL_DOWNLOAD" ||
    message.action === "PAUSE_DOWNLOAD" ||
    message.action === "RESUME_DOWNLOAD" ||
    message.action === "RETRY_DOWNLOAD") {
  (async () => {
    const ids = await getTrackedIds();

    if (!ids.includes(message.id)) {
      throw new Error(
        "This download is not managed by the extension."
      );
    }

    const results = await chrome.downloads.search({
      id: message.id
    });

    const item = results[0];

    if (!item) {
      throw new Error("Download not found.");
    }

    if (message.action === "CANCEL_DOWNLOAD") {
      
      if (item.state !== "in_progress") {
        throw new Error("Only active downloads can be cancelled.");
      }

      await chrome.downloads.cancel(message.id);
    }



if (message.action === "RETRY_DOWNLOAD") {
  const stored = await chrome.storage.local.get(DOWNLOAD_RETRY_KEY);
  const retryInfo = stored[DOWNLOAD_RETRY_KEY] || {};
  const info = retryInfo[message.id];

  if (item.state !== "interrupted") {
    throw new Error("Only interrupted downloads can be retried.");
  }

  if (!info || !info.url) {
    throw new Error("Original download information not found.");
  }

  // HLS downloads must be rebuilt from the original playlist.
  if (info.type === "hls") {
    const mediaUrl = new URL(info.url);
    const pageUrl = new URL(info.pageUrl);

    if (
      !["http:", "https:"].includes(mediaUrl.protocol) ||
      !["http:", "https:"].includes(pageUrl.protocol)
    ) {
      throw new Error("Invalid HLS retry URL.");
    }

    if (
      isYouTubeHost(mediaUrl.hostname) ||
      isYouTubeHost(pageUrl.hostname)
    ) {
      throw new Error("YouTube downloads are not supported.");
    }

    if (!/\.m3u8$/i.test(mediaUrl.pathname)) {
      throw new Error("The original resource is not an HLS playlist.");
    }

    const permission = {
      origins: [`${mediaUrl.origin}/*`]
    };

    if (!await chrome.permissions.contains(permission)) {
      throw new Error("Permission for this media origin is required.");
    }

    await ensureOffscreenDocument();

    const result = await chrome.runtime.sendMessage({
      action: "PROCESS_HLS",
      url: mediaUrl.href
    });

    if (!result?.ok || !result.blobUrl) {
      throw new Error(
        result?.error || "Could not rebuild the HLS download."
      );
    }

    let newId;

    try {
      newId = await chrome.downloads.download({
        url: result.blobUrl,
        filename: info.filename || result.filename || "video-stream.ts",
        saveAs: true
      });

      await saveTrackedId(newId);

      const updatedStored = await chrome.storage.local.get(
        DOWNLOAD_RETRY_KEY
      );

      const updatedRetryInfo = updatedStored[DOWNLOAD_RETRY_KEY] || {};

      updatedRetryInfo[newId] = {
        ...info
      };

      await chrome.storage.local.set({
        [DOWNLOAD_RETRY_KEY]: updatedRetryInfo
      });

      sendResponse({
        ok: true,
        downloadId: newId
      });

      await refreshPopup();

    } finally {
      setTimeout(() => {
        chrome.runtime.sendMessage({
          action: "RELEASE_HLS_BLOB",
          blobUrl: result.blobUrl
        }).catch(() => {});
      }, 120000);
    }

    return;
  }

  // Normal direct-video retry.
  const originalFilename = item.filename
    ? item.filename.split(/[\\/]/).pop()
    : "";

  const filename =
    originalFilename ||
    info.filename ||
    getSuggestedFilename(info.url);

  const newId = await chrome.downloads.download({
    url: info.url,
    filename,
    saveAs: true
  });

  await saveTrackedId(newId);

  await saveRetryInfo(newId, info.url, filename);
}



    if (message.action === "PAUSE_DOWNLOAD") {
      if (item.state !== "in_progress" || item.paused) {
        throw new Error("This download cannot be paused right now.");
      }

      await chrome.downloads.pause(message.id);
    }

    if (message.action === "RESUME_DOWNLOAD") {
      if (item.state !== "in_progress" || !item.paused) {
        throw new Error("This download cannot be resumed right now.");
      }

      await chrome.downloads.resume(message.id);
    }

    sendResponse({ ok: true });
    await refreshPopup();
  })().catch(error => {
    sendResponse({
      ok: false,
      error: error.message || "The download action failed."
    });
  });

  return true;
}


  if (message.action === "OPEN_DOWNLOAD" ||message.action === "SHOW_DOWNLOAD") {
    (async () => {
      const ids = await getTrackedIds();

      if (!ids.includes(message.id)) {
        throw new Error("This download is not managed by the extension.");
      }

      const results = await chrome.downloads.search({
        id: message.id
      });

      const item = results[0];

      if (!item || item.state !== "complete") {
        throw new Error("Only completed downloads can be opened or shown.");
      }

      if (message.action === "OPEN_DOWNLOAD") {
        await chrome.downloads.open(message.id);
      } else {
        await chrome.downloads.show(message.id);
      }

      sendResponse({ ok: true });
    })().catch(error => {
      sendResponse({
        ok: false,
        error: error.message || "Could not open the downloaded file."
      });
    });

    return true;
  }

  if (message.action === "GET_COMPLETED_DOWNLOAD") {
  (async () => {
    const ids = await getTrackedIds();

    if (!ids.includes(message.id)) {
      throw new Error("This download is not managed by the extension.");
    }

    const results = await chrome.downloads.search({
      id: message.id
    });

    const item = results[0];

    if (!item || item.state !== "complete") {
      throw new Error("Only completed downloads can be opened.");
    }

    sendResponse({
      ok: true,
      url: item.url
    });
  })().catch(error => {
    sendResponse({
      ok: false,
      error: error.message || "Could not retrieve the download."
    });
  });

  return true;
}
});
