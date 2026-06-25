function clearPendingState(session) {
  if (!session?.pendingUserInputRequest) {
    return null;
  }
  const pending = session.pendingUserInputRequest;
  clearTimeout(pending.timeoutHandle);
  session.pendingUserInputRequest = null;
  session.lastActivityAt = Date.now();
  return pending;
}

function normalizeText(value) {
  return String(value ?? "").trim();
}

function toUniqueStringArray(values) {
  return Array.from(new Set(
    values.map((item) => normalizeText(item)).filter(Boolean)
  ));
}

function buildPendingAnchorState(session, pendingRequest) {
  const anchor = pendingRequest?.anchors || session?.activeEventAnchor || {};
  const chatId = normalizeText(pendingRequest?.chatId || anchor.chatId);
  const sourceMessageId = normalizeText(pendingRequest?.sourceMessageId || anchor.sourceMessageId || anchor.messageId);
  const activeMessageId = normalizeText(pendingRequest?.activeMessageId || session?.activeMessageId || anchor.activeMessageId || anchor.messageId);
  const threadId = normalizeText(pendingRequest?.threadId || anchor.threadId);
  const rootId = normalizeText(pendingRequest?.rootId || anchor.rootId);
  const parentId = normalizeText(pendingRequest?.parentId || anchor.parentId);
  const candidateIds = toUniqueStringArray([
    ...(Array.isArray(pendingRequest?.candidateIds) ? pendingRequest.candidateIds : []),
    sourceMessageId,
    activeMessageId,
    threadId,
    rootId,
    parentId
  ]);

  return {
    chatId,
    sourceMessageId,
    activeMessageId,
    threadId,
    rootId,
    parentId,
    candidateIds
  };
}

export function formatQuestionBlock(questions) {
  if (!Array.isArray(questions) || !questions.length) {
    return "I need more information before I can continue.";
  }
  const lines = ["I need more information before I can continue:"];
  questions.forEach((question, index) => {
    lines.push(`${index + 1}. ${question.header || question.id}: ${question.question}`);
    if (Array.isArray(question.options) && question.options.length) {
      lines.push(`Options: ${question.options.map((item) => item.label).join(", ")}`);
    }
  });
  return lines.join("\n");
}

export function parseStructuredAnswers(questions, text) {
  if (!Array.isArray(questions) || !questions.length) {
    return {};
  }
  if (questions.length === 1) {
    return {
      [questions[0].id]: { answers: [text] }
    };
  }

  const lines = String(text).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const answers = {};
  for (const question of questions) {
    const match = lines.find((line) => {
      const lowerLine = line.toLowerCase();
      return lowerLine.startsWith(`${question.id.toLowerCase()}:`)
        || lowerLine.startsWith(`${String(question.header || "").toLowerCase()}:`);
    });
    if (match) {
      const [, rawAnswer = ""] = match.split(/:(.+)/);
      answers[question.id] = {
        answers: [rawAnswer.trim()]
      };
    }
  }

  if (!Object.keys(answers).length) {
    answers[questions[0].id] = { answers: [text] };
  }
  return answers;
}

export function mapTextToElicitationContent(schema, text) {
  const trimmed = String(text ?? "").trim();
  const parsed = (() => {
    try {
      return JSON.parse(trimmed);
    } catch {
      return null;
    }
  })();
  if (parsed && typeof parsed === "object") {
    return parsed;
  }

  const properties = schema?.properties || {};
  const propertyKeys = Object.keys(properties);
  if (propertyKeys.length === 1) {
    const key = propertyKeys[0];
    const property = properties[key];
    if (property?.type === "number") {
      const numberValue = Number(trimmed);
      return { [key]: Number.isFinite(numberValue) ? numberValue : trimmed };
    }
    if (property?.type === "boolean") {
      return { [key]: /^(true|yes|1)$/i.test(trimmed) };
    }
    return { [key]: trimmed };
  }
  return { answer: trimmed };
}

export function createPendingRequest(session, pendingRequest, timeoutMs, onTimeout) {
  return new Promise((resolve) => {
    const anchorState = buildPendingAnchorState(session, pendingRequest);
    const timeoutHandle = setTimeout(() => {
      if (session.pendingUserInputRequest?.resolve !== resolve) {
        return;
      }
      session.pendingUserInputRequest = null;
      session.state = "idle";
      session.lastActivityAt = Date.now();
      session.skipCurrentTurnReply = true;
      resolve(pendingRequest.timeoutResult);
      void onTimeout?.(pendingRequest);
    }, timeoutMs);

    session.pendingUserInputRequest = {
      ...pendingRequest,
      ...anchorState,
      resolve,
      timeoutHandle
    };
    session.state = "awaiting_user_input";
  });
}

export function resolvePendingRequest(session, userText) {
  const pending = clearPendingState(session);
  if (!pending) {
    return false;
  }
  session.state = "turn_running";

  if (pending.kind === "tool_request") {
    pending.resolve({
      answers: parseStructuredAnswers(pending.questions, userText)
    });
    return true;
  }

  pending.resolve({
    action: "accept",
    content: mapTextToElicitationContent(pending.schema, userText),
    _meta: null
  });
  return true;
}
