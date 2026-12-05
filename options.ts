
import { randomUUID } from 'node:crypto';
import * as vscode from 'vscode';

import { getLogger } from '../../utils/logger';

import { extractWorkflowInputs } from '../workflows/inputs/workflow-input-mapper';
import { validateWorkflowInputs } from '../workflows/inputs/workflow-input-validator';

import type { WorkflowService } from '../workflows/services/workflow-service';

import type {
  WorkflowInput,
  WorkflowTemplate,
} from '../workflows/workflow.types';

import { renderWorkflowForm } from './workflow-form-html';

const logger = getLogger('argo:workflow-form-panel');

export class WorkflowFormPanel implements vscode.Disposable {
  private panel: vscode.WebviewPanel | undefined;
  private formId: string | undefined;
  private templateName: string | undefined;
  private inputs: readonly WorkflowInput[] = [];

  /**
   * Creates a workflow form panel.
   *
   * @param extensionUri - Extension root URI.
   * @param workflowService - Workflow execution service.
   */
  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly workflowService: WorkflowService,
  ) {}

  /**
   * Opens a workflow execution form.
   *
   * @param template - Selected workflow template.
   * @returns Nothing.
   */
  open(template: WorkflowTemplate): void {
    this.formId = randomUUID();
    this.templateName = template.metadata.name;
    this.inputs = extractWorkflowInputs(template);

    if (!this.panel) {
      this.panel = this.createPanel();
    }

    this.panel.webview.html = renderWorkflowForm(
      this.templateName,
      this.inputs,
      this.getResourceUri(
        this.panel.webview,
        'workflow-form.css',
      ),
      this.panel.webview.cspSource,
      this.getResourceUri(
        this.panel.webview,
        'workflow-form.js',
      ),
      this.formId,
    );

    this.panel.reveal();
  }

  /**
   * Creates a webview panel and registers its subscriptions.
   *
   * @returns Created webview panel.
   */
  private createPanel(): vscode.WebviewPanel {
    const panel = vscode.window.createWebviewPanel(
      'gdBuilder.argo.workflowForm',
      'Run Workflow',
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        localResourceRoots: [
          vscode.Uri.joinPath(
            this.extensionUri,
            'media',
            'argo',
          ),
        ],
      },
    );

    const messageSubscription =
      panel.webview.onDidReceiveMessage(
        (message: unknown): void => {
          void this.handleMessage(message);
        },
      );

    const stateSubscription =
      this.workflowService.onStateChanged(
        (): void => {
          void this.publishState();
        },
      );

    panel.onDidDispose((): void => {
      messageSubscription.dispose();
      stateSubscription.dispose();

      this.panel = undefined;
      this.formId = undefined;
      this.templateName = undefined;
      this.inputs = [];
    });

    return panel;
  }

  /**
   * Handles messages received from the webview.
   *
   * @param message - Incoming webview message.
   * @returns Promise resolved after message processing.
   */
  private async handleMessage(
    message: unknown,
  ): Promise<void> {
    if (
      typeof message !== 'object' ||
      message === null ||
      !('type' in message) ||
      !('formId' in message) ||
      typeof message.formId !== 'string' ||
      message.formId !== this.formId
    ) {
      return;
    }

    switch (message.type) {
      case 'ready':
        await this.publishState();
        break;

      case 'submit':
        await this.submitWorkflow(
          'parameters' in message
            ? message.parameters
            : undefined,
          message.formId,
        );
        break;
    }
  }

  /**
   * Validates input parameters and submits the workflow.
   *
   * @param parameters - Submitted workflow parameters.
   * @param formId - Current form identifier.
   * @returns Promise resolved after submission.
   */
  private async submitWorkflow(
    parameters: unknown,
    formId: string,
  ): Promise<void> {
    try {
      if (!this.templateName) {
        return;
      }

      const result = validateWorkflowInputs(
        this.inputs,
        parameters,
      );

      if (!result.valid) {
        void vscode.window.showErrorMessage(
          result.errors.join('\n'),
        );

        return;
      }

      await this.workflowService.run(
        this.templateName,
        result.parameters,
      );
    } catch (error: unknown) {
      const message =
        error instanceof Error
          ? error.message
          : 'Unknown workflow execution error';

      void vscode.window.showErrorMessage(
        `Failed to start workflow: ${message}`,
      );
    } finally {
      await this.publishState(formId, true);
    }
  }

  /**
   * Publishes the current execution state to the webview.
   *
   * @param formId - Target form identifier.
   * @param submissionFinished - Whether submission has finished.
   * @returns Promise resolved after the delivery attempt.
   */
  private async publishState(
    formId = this.formId,
    submissionFinished = false,
  ): Promise<void> {
    const panel = this.panel;

    if (
      !panel ||
      !formId ||
      formId !== this.formId
    ) {
      return;
    }

    const state = this.workflowService.getState();
    const workflow = state.workflow;

    try {
      await panel.webview.postMessage({
        type: 'stateChanged',
        formId,
        submissionFinished,
        state: {
          isRunning: state.isRunning,
          error: state.error,
          workflow: workflow
            ? {
                name: workflow.metadata.name,
                namespace: workflow.metadata.namespace,
                phase: workflow.status?.phase ?? '',
              }
            : undefined,
        },
      });
    } catch {
      logger.warn(
        'Failed to publish workflow state',
      );
    }
  }

  /**
   * Resolves a webview resource URI.
   *
   * @param webview - Target webview.
   * @param fileName - Resource file name.
   * @returns Webview resource URI as a string.
   */
  private getResourceUri(
    webview: vscode.Webview,
    fileName: string,
  ): string {
    return webview.asWebviewUri(
      vscode.Uri.joinPath(
        this.extensionUri,
        'media',
        'argo',
        fileName,
      ),
    ).toString();
  }

  /**
   * Disposes the workflow form panel.
   *
   * @returns Nothing.
   */
  dispose(): void {
    this.panel?.dispose();
  }
}
