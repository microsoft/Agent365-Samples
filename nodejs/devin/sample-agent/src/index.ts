// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import "./otel";
import { shutdownMicrosoftOpenTelemetry } from '@microsoft/opentelemetry';
import {
  AuthConfiguration,
  authorizeJWT,
  CloudAdapter,
  loadAuthConfigFromEnv,
  Request,
} from "@microsoft/agents-hosting";
import express, { Response } from "express";
import { agentApplication } from "./agent";

const authConfig: AuthConfiguration = loadAuthConfigFromEnv();
const adapter = new CloudAdapter(authConfig);

const app = express();
app.use(express.json());
app.use(authorizeJWT(authConfig));

app.post("/api/messages", async (req: Request, res: Response) => {
  await adapter.process(req, res, async (context) => {
    const app = agentApplication;
    await app.run(context);
  });
});

const port = process.env.PORT || 3978;
const listener = app
  .listen(port, () => {
    console.log(
      `\nServer listening to port ${port} for appId ${authConfig.clientId} debug ${process.env.DEBUG}`
    );
  })
  .on("error", async (err) => {
    console.error(err);
    process.exit(1);
  })
  .on("close", async () => {
    console.log("Server is shutting down...");
    try {
      await shutdownMicrosoftOpenTelemetry();
      process.exit(0);
    } catch (error) {
      console.error('Telemetry shutdown failed:', error);
      process.exit(1);
    }
  });

process.once('SIGINT', () => listener.close());
process.once('SIGTERM', () => listener.close());
