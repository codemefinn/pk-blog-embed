import { markdownToHtml } from "./markdown.js";

(function initCarrdBlog() {
  // ------------------------------------------------------------
  // Configuration
  // ------------------------------------------------------------
  const script = document.querySelector(
    'script[src*="/pk-blog-embed@"][type="module"][data-base-url], ' +
      'script[src*="/pk-blog-embed@"][type="module"][data-owner][data-repo]',
  );

  if (!script) {
    console.error(
      "Carrd Blog: Unable to find the embed script or its configuration.",
    );
    return;
  }

  const config = {
    owner: script.dataset.owner,
    repo: script.dataset.repo,
    branch: script.dataset.branch || "main",
    postsDirectory: script.dataset.postsDirectory || "posts",
    postsPerPage: Number(script.dataset.postsPerPage) || 6,
    hideCredit:
      script.dataset.hideCredit !== undefined &&
      script.dataset.hideCredit !== "false",

    selectors: {
      gallery: script.dataset.gallery || "",
      title: script.dataset.title || "",
      date: script.dataset.date || "",
      content: script.dataset.content || "",
      tags: script.dataset.tags || "",
      pagination: script.dataset.pagination || "",
      articlesSection: script.dataset.articlesSection || "",
      articleSection: script.dataset.articleSection || "",
    },
  };

  const gallery = document.getElementById(config.selectors.gallery);
  const list = gallery?.querySelector("ul");
  const titleElement = document.getElementById(config.selectors.title);
  const dateElement = document.getElementById(config.selectors.date);
  const contentElement = document.getElementById(config.selectors.content);
  const pagination = document.getElementById(config.selectors.pagination);
  const template = list?.querySelector("li")?.cloneNode(true) ?? null;
  const tagsList = document.getElementById(config.selectors.tags);
  const tagsTemplate = tagsList?.querySelector("li")?.cloneNode(true) ?? null;

  [tagsList, pagination].forEach((element) => {
    element?.querySelectorAll("li > a").forEach((item) => {
      if (item.getAttribute("aria-disabled") !== "true") {
        item.style.cursor = "pointer";
      }
    });
  });

  let currentPage = 1;
  let allPosts = [];
  let galleryPosts = [];
  let filteredPosts = [];
  let activeTag = "";
  let postsPromise = null;
  let articleRequestId = 0;

  const postCache = new Map();
  const postCardCache = new Map();
  const postRequests = new Map();

  let postsFetchedAt = 0;
  let postsLoaded = false;
  const POSTS_CACHE_TTL = 60 * 1000;

  // Preserve the original page metadata.
  const originalDocumentTitle = document.title;
  let descriptionMeta = document.querySelector('meta[name="description"]');
  const originalDescription = descriptionMeta?.content ?? null;

  const customBaseUrl = script.dataset.baseUrl || "";
  const RAW_BASE_URL = customBaseUrl
    ? customBaseUrl.endsWith("/")
      ? customBaseUrl
      : `${customBaseUrl}/`
    : `https://raw.githubusercontent.com/${config.owner}/${config.repo}/${config.branch}/`;

  // ------------------------------------------------------------
  // Usage statistics (only with data-base-url)
  // ------------------------------------------------------------
  // No cookies. Each page is counted at most once per page load (the Set
  // lives in memory only). The only browser storage is the optional owner
  // opt-out flag below. Without data-base-url nothing is ever sent.
  const trackedPages = new Set();
  const trackingAllowed = Boolean(customBaseUrl);

  // Site owner opt-out: open the page once with ?pk-ignore=1 to stop counting
  // this browser (?pk-ignore=0 turns counting back on). The only thing stored
  // is a flag in this browser, and only when the owner opens that link.
  let ignored = false;
  try {
    const flag = new URLSearchParams(window.location.search).get("pk-ignore");
    if (flag === "1") window.localStorage.setItem("pk-ignore", "1");
    else if (flag === "0") window.localStorage.removeItem("pk-ignore");
    ignored = window.localStorage.getItem("pk-ignore") === "1";
  } catch {
    // Storage may be blocked; count normally then.
  }

  function trackView(page, extra) {
    if (!trackingAllowed || ignored || trackedPages.has(page)) return;
    trackedPages.add(page);

    try {
      const url = `${RAW_BASE_URL}view`;
      const body = JSON.stringify({ page, ...extra });
      // text/plain keeps this a "simple" request, so no CORS preflight is needed.
      if (navigator.sendBeacon && navigator.sendBeacon(url, body)) return;
      fetch(url, {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body,
        keepalive: true,
        credentials: "omit",
      }).catch(() => {});
    } catch {
      // Statistics must never break the page.
    }
  }

  // The page load itself is counted by the backend when posts.json is requested.
  // The first request of a page load carries the referring site's hostname
  // (?ref=, empty when there is none); later refetches carry ?r=1 so they are
  // not counted again. Only with data-base-url, so nothing goes to GitHub.
  let postsRequested = false;
  function postsQuery() {
    if (!customBaseUrl) return "";
    if (postsRequested || ignored) return "?r=1";
    postsRequested = true;
    if (!trackingAllowed) return "";
    let ref = "";
    try {
      if (document.referrer) ref = new URL(document.referrer).hostname;
    } catch {
      // Ignore an unreadable referrer.
    }
    return `?ref=${encodeURIComponent(ref)}`;
  }

  // A section view, from a "#section-id" link or URL hash. An empty hash
  // (example.com, example.com/ or example.com/#) is the home section. The
  // article section is not counted here.
  const HOME_SECTION = "home";
  function trackSection(hash, { emptyIsHome = true } = {}) {
    let id = String(hash || "")
      .replace(/^#/, "")
      .toLowerCase();
    if (!id) {
      if (!emptyIsHome) return;
      id = HOME_SECTION;
    }
    if (id === String(config.selectors.articleSection).toLowerCase()) return;
    trackView(`section:${id}`);
  }

  // ------------------------------------------------------------
  // Shared helpers
  // ------------------------------------------------------------

  function getPostSlug() {
    return new URL(window.location.href).searchParams.get("slug");
  }

  function formatDate(value) {
    if (!value) return "";

    // Treat YYYY-MM-DD as a UTC date to avoid timezone shifts.
    const date = new Date(
      /^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00Z` : value,
    );

    if (Number.isNaN(date.getTime())) return "";

    return new Intl.DateTimeFormat("en-US", {
      year: "numeric",
      month: "short",
      day: "numeric",
      timeZone: "UTC",
    }).format(date);
  }

  function getArticleUrl(slug) {
    const url = new URL(window.location.href);
    url.searchParams.delete("slug");
    url.searchParams.delete("post");
    url.searchParams.set("slug", slug);
    url.hash = config.selectors.articleSection;
    return url.toString();
  }

  // Returns the article slug if the URL points to an article on this site.
  function getArticleSlugFromUrl(url) {
    if (url.origin !== window.location.origin) return null;

    const sectionId = String(config.selectors.articleSection);

    // /?slug=<slug>#<article section>
    if (url.searchParams.has("slug") && url.hash === `#${sectionId}`) {
      return url.searchParams.get("slug");
    }

    // /<article section>/<slug> (the pretty URL served through PKRoute)
    const parts = url.pathname.split("/").filter(Boolean);
    if (
      parts.length === 2 &&
      parts[0].toLowerCase() === sectionId.toLowerCase()
    ) {
      try {
        return decodeURIComponent(parts[1]);
      } catch {
        return null;
      }
    }

    return null;
  }

  // Same-site article links inside an article should not open a new tab.
  function localizeArticleLinks(root) {
    root.querySelectorAll('a[target="_blank"]').forEach((link) => {
      if (getArticleSlugFromUrl(new URL(link.href, window.location.href))) {
        link.removeAttribute("target");
        link.removeAttribute("rel");
      }
    });
  }

  function getSafeImageUrl(value) {
    if (typeof value !== "string" || !value.trim()) return null;

    try {
      const url = new URL(value.trim());
      return ["https:", "http:"].includes(url.protocol) ? url.href : null;
    } catch {
      return null;
    }
  }

  function parseFrontMatter(markdown) {
    const normalized = markdown.replace(/^\uFEFF/, "").trimStart();
    const match = normalized.match(
      /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/,
    );

    if (!match) {
      throw new Error("Missing or invalid front matter.");
    }

    const metadata = {};
    for (const line of match[1].split(/\r?\n/)) {
      const item = line.match(
        /^(title|slug|date|cover|excerpt|comments):[ \t]*(.*)$/,
      );
      if (!item) continue;

      metadata[item[1]] = item[2].trim().replace(/^(['"])(.*)\1$/, "$2");
    }

    return {
      metadata,
      content: normalized.slice(match[0].length).trim(),
    };
  }

  function generateExcerpt(markdown, maxLength = 150) {
    const plainText = markdown
      .replace(/```[\s\S]*?```/g, " ")
      .replace(/!\[([^\]]*)\]\([^)]+\)/g, " ")
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .replace(/^\s{0,3}#{1,6}\s+/gm, "")
      .replace(/^\s*[-*+]\s+/gm, "")
      .replace(/^\s*\d+\.\s+/gm, "")
      .replace(/(\*\*|__)(.*?)\1/g, "$2")
      .replace(/(\*|_)(.*?)\1/g, "$2")
      .replace(/~~(.*?)~~/g, "$1")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/<[^>]*>/g, " ")
      .replace(/\s+/g, " ")
      .trim();

    if (plainText.length <= maxLength) return plainText;
    return plainText.slice(0, maxLength).trimEnd() + "...";
  }

  async function fetchMarkdownFile(file) {
    const encodedPath = file.path.split("/").map(encodeURIComponent).join("/");
    const rawUrl = `${RAW_BASE_URL}${encodedPath}?v=${file.sha}${ignored ? "&r=1" : ""}`;

    const response = await fetch(rawUrl, { cache: "no-store" });
    if (!response.ok) {
      throw new Error(`Failed to fetch ${file.path}: HTTP ${response.status}`);
    }

    const markdown = await response.text();
    const { metadata, content } = parseFrontMatter(markdown);

    const fileSlug = file.path
      .slice(`${config.postsDirectory}/`.length)
      .replace(/\.md$/i, "");
    const slug = metadata.slug || fileSlug;

    if (!metadata.title || !slug || !metadata.date) {
      throw new Error(`Missing title, slug, or date in ${file.path}`);
    }

    const post = {
      path: file.path,
      title: metadata.title,
      slug,
      date: metadata.date,
      cover: metadata.cover || "",
      excerpt: metadata.excerpt || generateExcerpt(content),
      comments: metadata.comments !== "false",
      content,
    };

    return post;
  }

  // ------------------------------------------------------------
  // postService
  // Reads GitHub Markdown files and caches successful results.
  // ------------------------------------------------------------

  let githubProfilePromise = null;
  let githubProfile = null;

  function fetchGitHubProfile() {
    if (!config.owner) return Promise.resolve(null);

    if (!githubProfilePromise) {
      githubProfilePromise = fetch(
        `https://api.github.com/users/${encodeURIComponent(config.owner)}`,
      )
        .then((response) => {
          if (!response.ok) {
            throw new Error("Failed to fetch GitHub profile.");
          }

          return response.json();
        })
        .then((profile) => {
          githubProfile = {
            username: profile.login,
            name: profile.name?.trim() || profile.login,
            avatar: profile.avatar_url,
            profileUrl: profile.blog || profile.html_url,
          };

          return githubProfile;
        })
        .catch((error) => {
          githubProfilePromise = null;
          throw error;
        });
    }

    return githubProfilePromise;
  }

  async function fetchPosts() {
    const now = Date.now();

    // Reuse cached posts within 60 seconds.
    if (postsLoaded && now - postsFetchedAt < POSTS_CACHE_TTL) {
      return allPosts;
    }

    // Avoid duplicate requests while fetching posts.json.
    if (postsPromise) {
      return postsPromise;
    }

    // The first request of a page load carries ?ref= (see postsQuery); repeat
    // requests are marked ?r=1 so the server does not count another site load.
    const postsUrl = `${RAW_BASE_URL}posts.json${postsQuery()}`;

    postsPromise = (async () => {
      const response = await fetch(postsUrl, {
        cache: "no-cache",
      });

      if (!response.ok) {
        throw new Error(`Failed to fetch posts.json: HTTP ${response.status}`);
      }

      const data = await response.json();

      if (!Array.isArray(data)) {
        throw new Error("Invalid posts.json format.");
      }

      const posts = data.filter(
        (post) =>
          post &&
          typeof post.title === "string" &&
          typeof post.slug === "string" &&
          typeof post.date === "string" &&
          typeof post.path === "string" &&
          typeof post.sha === "string" &&
          post.path.startsWith(`${config.postsDirectory}/`) &&
          /\.md$/i.test(post.path),
      );

      posts.sort((a, b) => b.date.localeCompare(a.date));

      // Add publication status based on the current UTC date.
      const today = new Date().toISOString().slice(0, 10);

      const publishedPosts = posts.map((post) => ({
        ...post,
        published: /^\d{4}-\d{2}-\d{2}$/.test(post.date) && post.date <= today,
      }));

      allPosts = publishedPosts;
      postsLoaded = true;
      postsFetchedAt = Date.now();

      window.carrdBlog = {
        posts: publishedPosts,
        errors: [],
        loading: false,
      };

      return publishedPosts;
    })();

    try {
      return await postsPromise;
    } finally {
      postsPromise = null;
    }
  }

  async function fetchPost(slug) {
    if (!slug) {
      throw new Error("Missing article slug.");
    }

    const posts = await fetchPosts();
    const summary = posts.find((post) => post.slug === slug);

    if (!summary || summary.published !== true) {
      throw new Error("Article not found.");
    }

    const cached = postCache.get(slug);

    // Reuse cached article if its SHA is unchanged.
    if (cached && cached.path === summary.path && cached.sha === summary.sha) {
      return cached.post;
    }

    // Identify requests by slug and SHA to avoid mixing versions.
    const requestKey = `${slug}:${summary.sha}`;

    // Avoid duplicate requests for the same article version.
    if (postRequests.has(requestKey)) {
      return postRequests.get(requestKey);
    }

    const request = (async () => {
      const post = await fetchMarkdownFile({
        path: summary.path,
        sha: summary.sha,
      });

      const article = {
        ...post,
        ...summary,
        content: post.content,
      };

      if (post.slug !== slug) {
        throw new Error("Article slug does not match posts.json.");
      }

      // Only cache the result if it is still the latest version.
      const latestSummary = allPosts.find((item) => item.slug === slug);

      if (
        latestSummary &&
        latestSummary.path === summary.path &&
        latestSummary.sha === summary.sha
      ) {
        postCache.set(slug, {
          path: summary.path,
          sha: summary.sha,
          post: article,
        });
      }

      return article;
    })();

    postRequests.set(requestKey, request);

    try {
      return await request;
    } finally {
      postRequests.delete(requestKey);
    }
  }

  // ------------------------------------------------------------
  // galleryView
  // ------------------------------------------------------------

  function getPostTags(post) {
    if (!Array.isArray(post.tags)) return [];

    return [
      ...new Set(
        post.tags
          .filter((tag) => typeof tag === "string")
          .map((tag) => tag.trim())
          .filter(Boolean),
      ),
    ];
  }

  function renderTags() {
    if (!tagsList || !tagsTemplate) return;

    const firstItem = tagsList.querySelector("li");
    const firstLink = firstItem?.querySelector("a");

    if (!firstItem || !firstLink) return;

    // Keep the original first item and only update its count.
    firstItem.dataset.pkBlogTag = "";

    let countElement = firstLink.querySelector(".pk-blog-tags-count");

    if (!countElement) {
      countElement = document.createElement("span");
      countElement.className = "pk-blog-tags-count";
      firstLink.appendChild(countElement);
    }

    countElement.textContent = ` (${galleryPosts.length})`;
    firstLink.style.fontWeight = activeTag === "" ? "700" : "";
    firstLink.style.textDecoration = activeTag === "" ? "none" : "";

    // Remove previously generated tag items.
    Array.from(tagsList.children)
      .slice(1)
      .forEach((item) => item.remove());

    // Count each tag once per published post.
    const tagCounts = new Map();

    galleryPosts.forEach((post) => {
      getPostTags(post).forEach((tag) => {
        tagCounts.set(tag, (tagCounts.get(tag) || 0) + 1);
      });
    });

    // Display tags alphabetically.
    const sortedTags = [...tagCounts.entries()].sort((a, b) =>
      a[0].localeCompare(b[0]),
    );

    sortedTags.forEach(([tag, count], index) => {
      const item = tagsTemplate.cloneNode(true);
      const link = item.querySelector("a");

      if (!link) return;

      // Update the Carrd list item number.
      item.className = item.className.replace(
        /\bn\d+\b/,
        `n${String(index + 2).padStart(2, "0")}`,
      );

      item.dataset.pkBlogTag = tag;

      link.href = "#";
      link.textContent = `${tag} (${count})`;

      if (activeTag === tag) {
        link.style.fontWeight = "700";
        link.style.textDecoration = "none";
      }

      tagsList.appendChild(item);
    });
  }

  function initTags() {
    if (!tagsList || !tagsTemplate) return;

    tagsList.addEventListener("click", (event) => {
      const link = event.target.closest("a");

      if (!link || !tagsList.contains(link)) return;

      const item = link.closest("li");

      if (!item || !item.hasAttribute("data-pk-blog-tag")) {
        return;
      }

      event.preventDefault();

      activeTag = item.dataset.pkBlogTag;
      currentPage = 1;

      renderGallery(allPosts);
    });
  }

  function renderPagination(totalPages) {
    if (!pagination) return;

    const prevLink = pagination.querySelector("a.n01");
    const nextLink = pagination.querySelector("a.n02");

    pagination
      .querySelectorAll("[data-cms-page], [data-cms-ellipsis]")
      .forEach((item) => item.remove());

    const prevItem = prevLink?.closest("li");
    const nextItem = nextLink?.closest("li");

    if (!prevItem || !nextItem) {
      console.warn("[Carrd Blog] Pagination needs .n01 and .n02 links.");
      return;
    }

    const pageCount = Math.max(0, totalPages);

    // Show all pages when there are 5 or fewer.
    let pages = [];

    if (pageCount <= 5) {
      for (let page = 1; page <= pageCount; page++) {
        pages.push(page);
      }
    } else {
      // Always show the first and last pages,
      // plus the current page and its immediate neighbors.
      pages = [
        ...new Set([
          1,
          currentPage - 1,
          currentPage,
          currentPage + 1,
          pageCount,
        ]),
      ]
        .filter((page) => page >= 1 && page <= pageCount)
        .sort((a, b) => a - b);
    }

    const caption = gallery?.querySelector(".caption > p");
    const style = caption ? window.getComputedStyle(caption) : null;

    function insertItem(element, pageNumber) {
      const item = document.createElement("li");
      item.dataset.cmsPage = String(pageNumber);
      item.style.display = "flex";
      item.style.alignItems = "center";
      item.style.justifyContent = "center";

      const button = document.createElement("button");
      button.type = "button";
      button.textContent = String(pageNumber);
      button.dataset.page = String(pageNumber);
      button.setAttribute("aria-label", `Page ${pageNumber}`);

      button.style.fontFamily = style?.fontFamily || "inherit";
      // button.style.fontSize = style?.fontSize || "inherit";
      button.style.color = style?.color || "inherit";
      button.style.background = "transparent";
      button.style.border = "0";
      button.style.padding = "0 0.35em";
      button.style.cursor = "pointer";
      button.style.display = "inline-flex";
      button.style.alignItems = "center";
      button.style.justifyContent = "center";

      if (pageNumber === currentPage) {
        button.style.fontWeight = "700";
        button.style.textDecoration = "underline";
        button.setAttribute("aria-current", "page");
        button.disabled = true;
        button.style.cursor = "default";
      }

      item.appendChild(button);
      pagination.insertBefore(item, nextItem);
    }

    function insertEllipsis() {
      const item = document.createElement("li");
      item.style.color = style?.color || "inherit";
      item.style.fontFamily = style?.fontFamily || "inherit";
      item.style.fontSize = style?.fontSize || "inherit";
      item.dataset.cmsEllipsis = "true";
      item.textContent = "…";
      item.setAttribute("aria-hidden", "true");
      item.style.display = "flex";
      item.style.alignItems = "center";
      item.style.justifyContent = "center";
      item.style.padding = "0 0.2em";

      pagination.insertBefore(item, nextItem);
    }

    let previousPage = 0;

    for (const page of pages) {
      if (previousPage && page - previousPage > 1) {
        insertEllipsis();
      }

      insertItem(page, page);
      previousPage = page;
    }

    const disableArrow = (link, disabled) => {
      link.setAttribute("aria-disabled", String(disabled));
      link.style.opacity = disabled ? "0.35" : "";
      link.style.pointerEvents = disabled ? "none" : "";
    };

    disableArrow(prevLink, currentPage <= 1 || pageCount === 0);
    disableArrow(nextLink, currentPage >= pageCount || pageCount === 0);

    pagination.hidden = pageCount <= 1;
  }

  function initPagination() {
    if (!pagination) return;

    pagination.addEventListener("click", (event) => {
      const link = event.target.closest("a.n01, a.n02");
      const pageButton = event.target.closest("button[data-page]");
      if (!link && !pageButton) return;

      event.preventDefault();

      const totalPages = Math.ceil(filteredPosts.length / config.postsPerPage);
      if (pageButton) {
        currentPage = Number(pageButton.dataset.page);
      } else if (link.matches(".n01")) {
        currentPage--;
      } else {
        currentPage++;
      }

      currentPage = Math.max(1, Math.min(currentPage, Math.max(totalPages, 1)));
      renderGallery(allPosts);
    });
  }

  function renderPinIcon(item, post) {
    const existingPin = item.querySelector(".pk-blog-pin");
    item.classList.add("pk-blog-gallery-item");

    // Remove the icon if the post is not pinned.
    if (post.pin !== true) {
      existingPin?.remove();
      return;
    }

    // Avoid creating duplicate icons.
    if (existingPin) return;

    const pin = document.createElement("span");
    pin.className = "pk-blog-pin";
    pin.setAttribute("aria-label", "Pinned");
    pin.title = "Pinned";

    pin.innerHTML =
      '<svg viewBox="0 0 24 24" aria-hidden="true">' +
      '<path d="M16 3H8l1 6-3 3v2h5v7l1 1 1-1v-7h5v-2l-3-3 1-6Z"></path>' +
      "</svg>";

    item.appendChild(pin);
  }

  if (!document.getElementById("pk-blog-pin-styles")) {
    const style = document.createElement("style");
    style.id = "pk-blog-pin-styles";

    style.textContent = `
    .pk-blog-gallery-item {
      position: relative;
    }

    .pk-blog-pin {
      position: absolute;
      top: 12px;
      right: 12px;
      z-index: 2;
      display: flex;
      align-items: center;
      justify-content: center;
      width: 30px;
      height: 30px;
      border-radius: 50%;
      background: rgba(0, 0, 0, 0.45);
      color: #fff;
      pointer-events: none;
    }

    .pk-blog-pin svg {
      display: block;
      width: 18px;
      height: 18px;
      fill: currentColor;
    }
  `;

    document.head.appendChild(style);
  }

  function renderGallery(posts) {
    if (!list || !template) return;

    allPosts = posts;

    // Only display published posts in the gallery.
    galleryPosts = allPosts.filter((post) => post.published === true);

    // Pinned posts appear first, followed by the original date order.
    galleryPosts.sort(
      (a, b) =>
        Number(b.pin === true) - Number(a.pin === true) ||
        b.date.localeCompare(a.date),
    );

    // Update the tag list using all published posts.
    renderTags();

    // Apply the selected tag filter.
    filteredPosts = activeTag
      ? galleryPosts.filter((post) => getPostTags(post).includes(activeTag))
      : galleryPosts;

    const totalPages = Math.ceil(filteredPosts.length / config.postsPerPage);
    currentPage = Math.max(1, Math.min(currentPage, Math.max(totalPages, 1)));

    const startIndex = (currentPage - 1) * config.postsPerPage;
    const visiblePosts = filteredPosts.slice(
      startIndex,
      startIndex + config.postsPerPage,
    );

    if (!filteredPosts.length) {
      list.replaceChildren();
      const message = document.createElement("li");
      message.textContent = "No posts found.";
      list.appendChild(message);
      renderPagination(0);
      return;
    }

    const visibleItems = visiblePosts.map((post) => {
      let item = postCardCache.get(post.slug);

      if (!item) {
        item = template.cloneNode(true);
        const cardLink = item.querySelector("a");
        const image = item.querySelector("img");
        const frame = item.querySelector(".frame");
        const caption = item.querySelector(".caption");
        const articleUrl = getArticleUrl(post.slug);

        if (cardLink) cardLink.href = articleUrl;

        const coverUrl = getSafeImageUrl(post.cover);
        if (coverUrl && image) {
          image.src = coverUrl;
          image.alt = post.title || "";
          image.hidden = false;
          if (frame) frame.hidden = false;
        } else {
          image?.remove();
          frame?.remove();
        }

        if (caption) {
          const heading = document.createElement("strong");
          heading.innerHTML = markdownToHtml(post.title || "Untitled");
          let titleNode = heading;

          if (!cardLink || !cardLink.contains(caption)) {
            const titleLink = document.createElement("a");
            titleLink.href = articleUrl;
            titleLink.appendChild(heading);
            titleNode = titleLink;
          }

          const date = document.createElement("span");
          date.style.color = "#555555";
          date.style.display = "inline-block";
          date.textContent = formatDate(post.date);

          const excerpt = document.createElement("span");
          excerpt.innerHTML = markdownToHtml(post.excerpt || "");

          const paragraph = caption.querySelector("p");
          if (paragraph) {
            paragraph.replaceChildren(
              titleNode,
              document.createElement("br"),
              date,
              document.createElement("br"),
              excerpt,
            );
          }
        }

        postCardCache.set(post.slug, item);
      }

      renderPinIcon(item, post);

      return item;
    });

    list.replaceChildren(...visibleItems);
    renderPagination(totalPages);
  }

  // ------------------------------------------------------------
  // articleView
  // ------------------------------------------------------------

  function updateDocumentMetadata(post) {
    document.title = post.title || originalDocumentTitle;

    if (!descriptionMeta) {
      descriptionMeta = document.createElement("meta");
      descriptionMeta.name = "description";
      document.head.appendChild(descriptionMeta);
    }

    descriptionMeta.content = post.excerpt || "";
  }

  function restoreDocumentMetadata() {
    document.title = originalDocumentTitle;

    if (originalDescription === null) {
      descriptionMeta?.remove();
      descriptionMeta = null;
    } else if (descriptionMeta) {
      descriptionMeta.content = originalDescription;
    }
  }

  // Apply title and description from the posts.json summary right away,
  // without waiting for the article markdown to load.
  function previewDocumentMetadata(slug) {
    const summary = allPosts.find(
      (post) => post.slug === slug && post.published === true,
    );
    if (!summary) return;

    if (summary.title) document.title = summary.title;

    if (summary.excerpt) {
      if (!descriptionMeta) {
        descriptionMeta = document.createElement("meta");
        descriptionMeta.name = "description";
        document.head.appendChild(descriptionMeta);
      }
      descriptionMeta.content = summary.excerpt;
    }
  }

  function renderAuthor(post) {
    if (!dateElement) return;

    let authorElement = dateElement.querySelector(".blog-author");

    if (!authorElement) {
      authorElement = document.createElement("span");
      authorElement.className = "blog-author";
      dateElement.appendChild(authorElement);
    }

    authorElement.replaceChildren();

    dateElement.style.display = "flex";
    dateElement.style.alignItems = "center";
    dateElement.style.gap = "12px";

    const hasOwn = (key) => Object.prototype.hasOwnProperty.call(post, key);

    // Resolve author name.
    const author = hasOwn("author")
      ? post.author
      : githubProfile?.name || githubProfile?.username || null;

    // Resolve author URL.
    const authorUrl = hasOwn("author_url")
      ? post.author_url
      : githubProfile?.profileUrl || null;

    // Resolve author icon.
    const icon = hasOwn("icon") ? post.icon : githubProfile?.avatar || null;

    if (
      (author == null || !String(author).trim()) &&
      (icon == null || !String(icon).trim())
    ) {
      authorElement.hidden = true;
      return;
    }

    authorElement.hidden = false;

    const content = document.createElement("span");
    content.style.display = "inline-flex";
    content.style.alignItems = "center";
    content.style.gap = "8px";

    if (icon) {
      let imageUrl = null;

      try {
        const url = new URL(icon, window.location.href);

        if (["http:", "https:"].includes(url.protocol)) {
          imageUrl = url.href;
        }
      } catch {}

      if (imageUrl) {
        const image = document.createElement("img");
        image.src = imageUrl;
        image.alt = "";
        image.width = 32;
        image.height = 32;
        image.style.borderRadius = "50%";
        image.style.objectFit = "cover";

        content.appendChild(image);
      } else {
        const iconElement = document.createElement("span");
        iconElement.textContent = icon;
        content.appendChild(iconElement);
      }
    }

    if (author != null && String(author).trim()) {
      const name = document.createElement("span");
      name.textContent = author;
      content.appendChild(name);
    }

    if (authorUrl && content.childNodes.length) {
      try {
        const url = new URL(authorUrl);

        if (["http:", "https:"].includes(url.protocol)) {
          const link = document.createElement("a");
          link.href = url.href;
          link.target = "_blank";
          link.rel = "noopener noreferrer";
          link.style.color = "inherit";
          link.appendChild(content);
          authorElement.appendChild(link);
          return;
        }
      } catch {}
    }

    authorElement.appendChild(content);
  }

  function initCodeCopy() {
    if (!contentElement) return;

    // Add code block styles once.
    if (!document.getElementById("pk-blog-code-styles")) {
      const style = document.createElement("style");
      style.id = "pk-blog-code-styles";
      style.textContent = `
      .pk-blog-code-block {
        position: relative;
        box-sizing: border-box;
        margin: 1.25em 0;
        padding: 3.2em 1.2em 1.2em;
        overflow: hidden;
        border-radius: 10px;
        background: rgba(128, 128, 128, 0.1);
        border: 1px solid rgba(128, 128, 128, 0.3);
        color: inherit;
        text-align: left;
      }

      .pk-blog-code-block pre {
        display: block !important;
        box-sizing: border-box;
        max-width: 100%;
        margin: 0 !important;
        padding: 0 !important;
        overflow-x: auto;
        background: transparent !important;
        border: 0 !important;
        box-shadow: none !important;
        color: inherit !important;
        white-space: pre !important;
        text-align: left;
        line-height: 1.6;
      }

      .pk-blog-code-block pre code {
        display: block !important;
        width: max-content;
        min-width: 100%;
        margin: 0 !important;
        padding: 0 !important;
        background: transparent !important;
        border: 0 !important;
        box-shadow: none !important;
        color: inherit !important;
        font-family: Consolas, Monaco, "Courier New", monospace !important;
        font-size: 0.875em;
        line-height: inherit;
        white-space: pre !important;
      }

      .pk-blog-code-block .pk-blog-copy-button {
        position: absolute;
        top: 10px;
        right: 10px;
        display: flex;
        align-items: center;
        justify-content: center;
        width: 34px;
        height: 34px;
        padding: 0;
        border: 1px solid rgba(128, 128, 128, 0.3);
        border-radius: 6px;
        background: transparent;
        color: inherit;
        cursor: pointer;
        transition: background 0.2s, border-color 0.2s;
      }

      .pk-blog-code-block .pk-blog-copy-button:hover {
        background: rgba(128, 128, 128, 0.1);
        border-color: rgba(128, 128, 128, 0.5);
      }

      .pk-blog-code-block .pk-blog-copy-button svg {
        display: block;
        width: 18px;
        height: 18px;
        fill: none;
        stroke: currentColor;
        stroke-width: 1.7;
        stroke-linecap: round;
        stroke-linejoin: round;
      }

      .pk-blog-code-block .pk-blog-copy-button:disabled {
        opacity: 0.8;
        cursor: default;
      }
    `;

      document.head.appendChild(style);
    }

    const copyIcon =
      '<svg viewBox="0 0 24 24" aria-hidden="true">' +
      '<rect x="8" y="8" width="12" height="12" rx="2"></rect>' +
      '<path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3"></path>' +
      "</svg>";

    const checkIcon =
      '<svg viewBox="0 0 24 24" aria-hidden="true">' +
      '<path d="m5 12 4 4L19 6"></path>' +
      "</svg>";

    // Use event delegation for dynamically rendered articles.
    contentElement.addEventListener("click", async (event) => {
      const button = event.target.closest("[data-cms-copy-code]");

      if (!button || !contentElement.contains(button)) return;

      const codeBlock = button.closest(".pk-blog-code-block");
      const code = codeBlock?.querySelector("pre code");

      if (!code || button.disabled) return;

      try {
        await navigator.clipboard.writeText(code.textContent);

        button.innerHTML = checkIcon;
        button.setAttribute("aria-label", "Copied");
        button.title = "Copied";
        button.disabled = true;

        setTimeout(() => {
          button.innerHTML = copyIcon;
          button.setAttribute("aria-label", "Copy code");
          button.title = "Copy code";
          button.disabled = false;
        }, 1500);
      } catch (error) {
        console.error("[PK Blog] Unable to copy code:", error);

        button.setAttribute("aria-label", "Copy failed");
        button.title = "Copy failed";

        setTimeout(() => {
          button.setAttribute("aria-label", "Copy code");
          button.title = "Copy code";
        }, 1500);
      }
    });
  }

  function renderPostNavigation(post) {
    if (!contentElement) return;

    // Get published posts in the existing date order.
    const publishedPosts = allPosts.filter((item) => item.published === true);

    const currentIndex = publishedPosts.findIndex(
      (item) => item.slug === post.slug,
    );

    if (currentIndex === -1) return;

    // Posts are sorted newest first.
    const previousPost = publishedPosts[currentIndex + 1];
    const nextPost = publishedPosts[currentIndex - 1];

    if (!previousPost && !nextPost) return;

    // Add navigation styles once.
    if (!document.getElementById("pk-blog-post-navigation-styles")) {
      const style = document.createElement("style");
      style.id = "pk-blog-post-navigation-styles";
      style.textContent = `
      .pk-blog-post-navigation {
        display: grid;
        grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
        gap: 1.5rem;
        margin-top: 2.5em;
        padding-top: 1.25em;
        border-top: 1px solid rgba(128, 128, 128, 0.3);
      }

      .pk-blog-post-navigation a {
        display: flex;
        align-items: flex-start;
        gap: 0.5em;
        min-width: 0;
        color: inherit;
        text-decoration: none !important;
      }

      .pk-blog-post-navigation-next {
        justify-self: end;
        text-align: right;
        grid-column: 2;
      }

      .pk-blog-post-navigation-arrow {
        flex-shrink: 0;
      }

      .pk-blog-post-navigation-title {
        display: -webkit-box;
        -webkit-box-orient: vertical;
        -webkit-line-clamp: 2;
        overflow: hidden;
        overflow-wrap: anywhere;
        text-decoration: underline;
      }

      .pk-blog-post-navigation a:hover .pk-blog-post-navigation-title {
        text-decoration: underline;
      }

      .pk-blog-post-navigation-arrow {
        flex-shrink: 0;
      }

      @media (max-width: 600px) {
        .pk-blog-post-navigation {
          grid-template-columns: minmax(0, 1fr);
          gap: 0.85rem;
          justify-items: center;
        }

        .pk-blog-post-navigation-next {
          grid-column: 1;
          justify-self: center;
          text-align: left;
        }
      }
    `;

      document.head.appendChild(style);
    }

    const navigation = document.createElement("nav");
    navigation.className = "pk-blog-post-navigation";

    function createNavigationLink(targetPost, direction) {
      if (!targetPost) return;

      const link = document.createElement("a");
      link.href = getArticleUrl(targetPost.slug);
      link.className = `pk-blog-post-navigation-${direction}`;

      const arrow = document.createElement("span");
      arrow.className = "pk-blog-post-navigation-arrow";
      arrow.textContent = direction === "previous" ? "←" : "→";
      arrow.setAttribute("aria-hidden", "true");

      const title = document.createElement("span");
      title.className = "pk-blog-post-navigation-title";
      title.textContent = targetPost.title;

      if (direction === "previous") {
        link.append(arrow, title);
      } else {
        link.append(title, arrow);
      }

      navigation.appendChild(link);
    }

    createNavigationLink(previousPost, "previous");
    createNavigationLink(nextPost, "next");

    contentElement.appendChild(navigation);
  }

  function renderGiscus(post) {
    if (!contentElement || post.comments === false) return;

    // 客戶貼的 snippet 只當設定來源，本身不執行
    const source = document.querySelector(
      'script[type="text/plain"][src*="giscus.app/client.js"]',
    );
    if (!source) return;

    // client.js 會把 iframe 放進 .giscus；id 讓 GitHub 登入後能回到 #article
    const container = document.createElement("div");
    container.className = "giscus";
    container.style.marginTop = "2.5em";
    container.style.paddingTop = "1.25em";
    container.style.borderTop = "1px solid rgba(128, 128, 128, 0.3)";
    container.id = config.selectors.articleSection;

    const giscusScript = document.createElement("script");
    for (const { name, value } of source.attributes) {
      if (name !== "type") giscusScript.setAttribute(name, value);
    }
    giscusScript.dataset.mapping = "specific";
    giscusScript.dataset.term = post.slug;
    giscusScript.dataset.strict = "1";
    giscusScript.async = false;

    contentElement.append(container, giscusScript);
  }

  function renderShareButtons(post) {
    if (!dateElement) return;

    dateElement.classList.add("pk-blog-article-meta");

    if (!document.getElementById("pk-blog-share-mobile-style")) {
      const style = document.createElement("style");
      style.id = "pk-blog-share-mobile-style";
      style.textContent = `
    @media (max-width: 767px) {
      .pk-blog-article-meta {
        flex-wrap: wrap;
      }

      .pk-blog-article-meta .pk-blog-share {
        flex-basis: 100%;
        margin-left: 0 !important;
      }
    }
  `;
      document.head.appendChild(style);
    }

    const articleUrl = window.location.href;
    const isMobile =
      /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) ||
      (navigator.maxTouchPoints > 1 && /Macintosh/.test(navigator.userAgent));

    const title = post.title || "Untitled";

    const share = document.createElement("div");
    share.className = "pk-blog-share";

    Object.assign(share.style, {
      display: "inline-flex",
      alignItems: "center",
      gap: "10px",
      marginLeft: "auto",
    });

    function createIcon(markup) {
      const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");

      svg.setAttribute("viewBox", "0 0 24 24");
      svg.setAttribute("width", "18");
      svg.setAttribute("height", "18");
      svg.setAttribute("aria-hidden", "true");
      svg.innerHTML = markup;

      return svg;
    }

    const iconStyle = {
      display: "inline-flex",
      alignItems: "center",
      justifyContent: "center",
      padding: "4px",
      color: "inherit",
      background: "transparent",
      border: "0",
      cursor: "pointer",
      textDecoration: "none",
      lineHeight: "1",
      transition: "opacity 0.15s ease, transform 0.15s ease",
    };

    function createButton(label, markup, tag = "button") {
      const element = document.createElement(tag);

      if (tag === "button") {
        element.type = "button";
      }

      element.setAttribute("aria-label", label);
      element.title = label;

      Object.assign(element.style, iconStyle);

      element.addEventListener("mouseenter", () => {
        element.style.opacity = "0.6";
      });

      element.addEventListener("mouseleave", () => {
        element.style.opacity = "1";
        element.style.transform = "scale(1)";
      });

      element.addEventListener("mousedown", () => {
        element.style.transform = "scale(0.9)";
      });

      element.addEventListener("mouseup", () => {
        element.style.transform = "scale(1)";
      });

      element.appendChild(createIcon(markup));

      return element;
    }

    // Copy Link
    const copyButton = createButton(
      "Copy Link",
      '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3"/>',
    );

    copyButton.querySelector("svg").setAttribute("fill", "none");
    copyButton.querySelector("svg").setAttribute("stroke", "currentColor");
    copyButton.querySelector("svg").setAttribute("stroke-width", "1.8");

    copyButton.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(articleUrl);
      } catch {
        const textarea = document.createElement("textarea");
        textarea.value = articleUrl;
        textarea.style.position = "fixed";
        textarea.style.opacity = "0";
        document.body.appendChild(textarea);
        textarea.select();

        const copied = document.execCommand("copy");
        textarea.remove();

        if (!copied) {
          copyButton.title = "Copy failed";
          return;
        }
      }

      copyButton.title = "Copied!";

      const originalIcon = copyButton.firstChild;

      const checkIcon = createIcon(
        '<path d="m5 12 4 4L19 6" fill="none" stroke="currentColor" stroke-width="2"/>',
      );

      copyButton.replaceChild(checkIcon, originalIcon);

      setTimeout(() => {
        copyButton.title = "Copy Link";
        copyButton.replaceChild(originalIcon, checkIcon);
      }, 1500);
    });

    share.appendChild(copyButton);

    // Native Share
    if (typeof navigator.share === "function") {
      const nativeButton = createButton(
        "Share",
        '<circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><path d="m8.7 10.7 6.6-4.4M8.7 13.3l6.6 4.4"/>',
      );

      nativeButton.querySelector("svg").setAttribute("fill", "none");
      nativeButton.querySelector("svg").setAttribute("stroke", "currentColor");
      nativeButton.querySelector("svg").setAttribute("stroke-width", "1.8");

      nativeButton.addEventListener("click", async () => {
        try {
          await navigator.share({
            title: title,
            text: post.excerpt || title,
            url: articleUrl,
          });
        } catch (error) {
          if (error.name !== "AbortError") {
            console.error("[PK Blog] Unable to share:", error);
          }
        }
      });

      share.appendChild(nativeButton);
    }

    // Facebook
    const facebook = createButton(
      "Share on Facebook",
      '<path fill="currentColor" d="M13.5 21v-8h2.7l.4-3h-3.1V8.1c0-.9.3-1.5 1.6-1.5h1.7V3.9c-.3 0-1.4-.1-2.6-.1-2.6 0-4.3 1.6-4.3 4.5V10H7v3h2.9v8z"/>',
      "a",
    );

    facebook.href =
      "https://www.facebook.com/sharer/sharer.php?u=" +
      encodeURIComponent(articleUrl);
    facebook.target = "_blank";
    facebook.rel = "noopener noreferrer";

    if (!isMobile) {
      share.appendChild(facebook);
    }

    // X
    const x = createButton(
      "Share on X",
      '<path fill="currentColor" d="M18.9 2H22l-6.8 7.8L23.2 22h-6.3L12 14.6 5.5 22H2.3l7.3-8.4L1.8 2h6.5l4.5 6.8zm-1.1 18h1.7L7.3 3.9H5.5z"/>',
      "a",
    );

    x.href =
      "https://twitter.com/intent/tweet?" +
      new URLSearchParams({
        url: articleUrl,
        text: title,
      }).toString();
    x.target = "_blank";
    x.rel = "noopener noreferrer";

    if (!isMobile) {
      share.appendChild(x);
    }

    dateElement.appendChild(share);
  }

  function renderArticle(post) {
    if (!post) {
      if (titleElement) titleElement.textContent = "Article not found.";
      if (dateElement) dateElement.textContent = "";
      if (contentElement) contentElement.textContent = "";
      return;
    }

    updateDocumentMetadata(post);

    if (titleElement) {
      titleElement.innerHTML = markdownToHtml(post.title || "Untitled");
    }

    if (dateElement) {
      dateElement.textContent = formatDate(post.date);
      renderAuthor(post);
      renderShareButtons(post);
    }

    if (contentElement) {
      contentElement.innerHTML = markdownToHtml(post.content || "");
      localizeArticleLinks(contentElement);
      renderGiscus(post);
      renderPostNavigation(post);

      if (!config.hideCredit) {
        const credit = document.createElement("p");
        credit.style.cssText =
          "margin: 2em 0 0; text-align: center; font-size: 0.75em; opacity: 0.5;";

        const link = document.createElement("a");
        link.href = "https://plugin-kitchen.pkroute.com";
        link.target = "_blank";
        link.rel = "noopener";
        link.textContent = "PK";
        link.style.color = "inherit";

        credit.append("Blog powered by ", link);
        contentElement.appendChild(credit);
      }
    }
  }

  function renderArticleError(error) {
    console.error("[Carrd Blog] Unable to load article:", error);
    if (titleElement) titleElement.textContent = "Unable to load article.";
    if (dateElement) dateElement.textContent = "";
    if (contentElement) {
      contentElement.textContent =
        "Please check your website connection and try again.";
    }
  }

  async function loadCurrentGallery() {
    restoreDocumentMetadata();

    if (!list || !template) return;
    try {
      const posts = await fetchPosts();
      currentPage = 1;
      renderGallery(posts);
    } catch (error) {
      console.error("[Carrd Blog] Unable to load posts:", error);
      list.replaceChildren();
      const message = document.createElement("li");
      message.textContent =
        "Unable to load posts. Please check your website connection.";
      list.appendChild(message);
    }
  }

  async function loadCurrentArticle(slug) {
    const requestId = ++articleRequestId;
    if (titleElement) titleElement.textContent = "Loading article...";
    if (dateElement) dateElement.textContent = "";
    if (contentElement) contentElement.replaceChildren();

    try {
      await fetchPosts();
      if (requestId !== articleRequestId) return;
      previewDocumentMetadata(slug);

      const post = await fetchPost(slug);
      if (requestId !== articleRequestId) return;
      renderArticle(post);
    } catch (error) {
      if (requestId !== articleRequestId) return;
      renderArticleError(error);
    }
  }

  function initArticleNavigation() {
    document.addEventListener("click", (event) => {
      // 修飾鍵、非左鍵、已被別人處理的點擊，交給瀏覽器預設行為
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      ) {
        return;
      }

      const link = event.target.closest("a[href]");
      if (!link) return;

      // 指定在新視窗或其他框架開啟的連結，也不攔截
      if (link.target && link.target !== "_self") return;

      const slug = getArticleSlugFromUrl(
        new URL(link.href, window.location.href),
      );
      if (!slug) return;

      // Unknown or unpublished slug: let the browser handle it normally.
      if (
        allPosts.length &&
        !allPosts.some((post) => post.slug === slug && post.published === true)
      ) {
        return;
      }

      event.preventDefault();

      previewDocumentMetadata(slug);

      history.pushState(
        {
          ...history.state,
          cmsArticleSlug: slug,
        },
        "",
        new URL(getArticleUrl(slug)),
      );

      window.dispatchEvent(new HashChangeEvent("hashchange"));
      loadCurrentArticle(slug);
    });

    window.addEventListener("popstate", () => {
      const url = new URL(window.location.href);
      let slug = url.searchParams.get("slug");
      const isArticle =
        window.location.hash === `#${config.selectors.articleSection}`;

      // Restore the slug first, so the URL is complete before any hashchange fires.
      if (isArticle && !slug && history.state?.cmsArticleSlug) {
        slug = history.state.cmsArticleSlug;
        url.searchParams.set("slug", slug);
        history.replaceState(history.state, "", url);
      }

      window.dispatchEvent(new HashChangeEvent("hashchange"));

      if (!isArticle) trackSection(window.location.hash);

      if (isArticle) {
        if (slug) {
          loadCurrentArticle(slug);
        } else if (
          config.selectors.articlesSection === config.selectors.articleSection
        ) {
          loadCurrentGallery();
        }
      } else if (
        window.location.hash === `#${config.selectors.articlesSection}`
      ) {
        loadCurrentGallery();
      }
    });
  }

  function initSectionNavigation() {
    document.addEventListener(
      "click",
      (event) => {
        const link = event.target.closest("a[href]");
        if (!link) return;

        // const rawHref = link.getAttribute("href");
        // if (!rawHref || !rawHref.startsWith("#")) return;

        const rawHref = link.getAttribute("href") || "";
        const target = new URL(link.href, window.location.href);
        if (target.origin !== window.location.origin) return;

        // if (rawHref === `#${config.selectors.articleSection}`) return;
        // Through PKRoute the Worker turns "#contact" into "/contact".
        const segments = target.pathname.split("/").filter(Boolean);
        const isHomeLink = rawHref === "#" || rawHref.toLowerCase() === "#home";

        const id = isHomeLink
          ? "home"
          : rawHref.startsWith("#")
            ? rawHref.slice(1)
            : segments.length === 1
              ? decodeURIComponent(segments[0])
              : "";

        if (!id || (!isHomeLink && !document.getElementById(`${id}-section`)))
          return; // not a section link
        if (
          id.toLowerCase() ===
          String(config.selectors.articleSection).toLowerCase()
        )
          return;

        // trackSection(rawHref, { emptyIsHome: false });
        trackSection(`#${id}`, { emptyIsHome: false });

        const url = new URL(window.location.href);
        const slug = url.searchParams.get("slug");

        if (slug || url.searchParams.has("post")) {
          // Remove CMS parameters without removing unrelated parameters,
          // and keep the slug in this history entry's state in one step.
          url.searchParams.delete("slug");
          url.searchParams.delete("post");

          history.replaceState(
            {
              ...history.state,
              cmsArticleSlug: slug,
            },
            "",
            url,
          );
        }

        if (rawHref === `#${config.selectors.articlesSection}`) {
          loadCurrentGallery();
        }
      },
      true,
    );
  }

  function initCopyLinks() {
    document.addEventListener("click", async (event) => {
      const link = event.target.closest?.("a[data-cms-copy]");
      if (!link) return;

      event.preventDefault();
      const value = link.getAttribute("data-cms-copy") || "";
      const name = link.dataset.cmsCopyType === "copy" ? "_copy" : "_clipboard";
      const carrdCopy = window[name];

      // 優先使用 Carrd 內建行為（和原本 onclick 的呼叫方式相同）
      if (typeof carrdCopy === "function") {
        try {
          carrdCopy.call(window, event, value);
          return;
        } catch (error) {
          console.warn(`[PK Blog] ${name} failed, using fallback:`, error);
        }
      }

      try {
        await navigator.clipboard.writeText(value);
      } catch (error) {
        console.warn("[PK Blog] Unable to copy text:", error);
      }
    });
  }

  async function init() {
    // Read the URL before any await: later the Worker may already have replaced
    // /?slug=post#article with the pretty /article/post URL.
    const initialHash = window.location.hash;

    trackSection(window.location.hash);
    initSectionNavigation();
    initArticleNavigation();
    initPagination();
    initTags();
    initCodeCopy();
    initCopyLinks();

    const slug = getPostSlug();

    try {
      await fetchGitHubProfile();
    } catch (error) {
      console.warn("[Carrd Blog] Unable to load GitHub profile:", error);
    }

    if (slug && initialHash === `#${config.selectors.articleSection}`) {
      await loadCurrentGallery();
      await loadCurrentArticle(slug);
      return;
    }

    if (!list || !template) {
      console.error(
        "[Carrd Blog] Gallery template not found. Check the gallery ID and make sure it has at least one list item.",
      );
      return;
    }

    await loadCurrentGallery();
  }

  init();
})();
