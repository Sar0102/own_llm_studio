
(() => {
  const vscode = acquireVsCodeApi();

  const form = document.querySelector('form');

  if (!form) {
    return;
  }

  const submitButton = form.querySelector(
    'button[type="submit"]',
  );

  const workflowStatus = document.getElementById(
    'workflow-status',
  );

  const workflowPhase = document.getElementById(
    'workflow-phase',
  );

  const workflowError = document.getElementById(
    'workflow-error',
  );

  let submitting = false;

  /**
   * Renders the current workflow execution state.
   *
   * @param {Object} state - Current execution state.
   * @param {boolean} state.isRunning - Execution lock.
   * @param {Object} [state.workflow] - Workflow data.
   * @param {string} [state.workflow.phase] - Workflow phase.
   * @param {string} [state.error] - Execution error.
   * @returns {void}
   */
  function renderState(state) {
    if (submitButton) {
      submitButton.disabled =
        submitting || state.isRunning;
    }

    const phase = state.workflow?.phase ?? '';

    if (workflowStatus && workflowPhase) {
      workflowStatus.hidden =
        !state.isRunning && !state.workflow;

      workflowPhase.textContent =
        phase ||
        (state.isRunning
          ? 'Waiting for status...'
          : 'Unknown');

      workflowPhase.dataset.phase = phase;
    }

    if (workflowError) {
      workflowError.textContent = state.error ?? '';
      workflowError.hidden = !state.error;
    }
  }

  /**
   * Handles workflow form submission.
   *
   * @param {SubmitEvent} event - Form submission event.
   * @returns {void}
   */
  function handleSubmit(event) {
    event.preventDefault();

    if (
      submitting ||
      submitButton?.disabled ||
      !form.reportValidity()
    ) {
      return;
    }

    const parameters = Object.fromEntries(
      new FormData(form),
    );

    submitting = true;

    if (submitButton) {
      submitButton.disabled = true;
    }

    vscode.postMessage({
      type: 'submit',
      formId: form.dataset.formId,
      parameters,
    });
  }

  /**
   * Handles state updates received from the extension.
   *
   * @param {MessageEvent} event - Extension message.
   * @returns {void}
   */
  function handleMessage(event) {
    const message = event.data;

    if (
      message?.type !== 'stateChanged' ||
      message.formId !== form.dataset.formId ||
      typeof message.state?.isRunning !== 'boolean'
    ) {
      return;
    }

    if (message.submissionFinished === true) {
      submitting = false;
    }

    renderState(message.state);
  }

  form.addEventListener('submit', handleSubmit);

  window.addEventListener('message', handleMessage);

  renderState({ isRunning: true });

  vscode.postMessage({
    type: 'ready',
    formId: form.dataset.formId,
  });
})();
