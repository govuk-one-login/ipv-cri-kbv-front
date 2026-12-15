import "express";
import "express-async-errors";

import path from "node:path";
import { fileURLToPath } from "node:url";
import session from "express-session";
import { DynamoDB } from "@aws-sdk/client-dynamodb";
import connectDynamoDB from "connect-dynamodb";
import {
  frontendUiMiddlewareIdentityBypass,
  getHelmetConfig,
  locals as frontendUiLocals,
  localsMiddleware,
  settings as frontendUiSettings,
} from "@govuk-one-login/frontend-ui";
import { frontendVitalSignsInitFromApp } from "@govuk-one-login/frontend-vital-signs";
import { appSetup } from "@govuk-one-login/di-ipv-cri-common-express/bootstrap/index.js";
import { customFetchMiddleware } from "@govuk-one-login/di-ipv-cri-common-express/lib/custom-fetch.js";
import { setProtocolHeader } from "@govuk-one-login/di-ipv-cri-common-express/lib/headers.js";
import { setI18n } from "@govuk-one-login/di-ipv-cri-common-express/lib/i18next/index.js";
import { setScenarioHeader } from "@govuk-one-login/di-ipv-cri-common-express/lib/scenario-headers.js";
import { getRedisConfig } from "@govuk-one-login/di-ipv-cri-common-express/lib/redis.js";
import { redirectAsErrorToCallback } from "@govuk-one-login/di-ipv-cri-common-express/lib/error-handling.js";
import { oauth2Router } from "@govuk-one-login/di-ipv-cri-common-express/routes/oauth2/index.js";

import {
  API,
  APP,
  PORT,
  SESSION_SECRET,
  SESSION_TABLE_NAME,
  SESSION_TTL,
  OVERLOAD_PROTECTION,
} from "./lib/config.js";
import { setAPIConfig, setOAuthPaths } from "./lib/settings.js";
import kbvRouter from "./app/kbv/index.js";

const DynamoDBStore = connectDynamoDB(session);

const dynamodb = new DynamoDB({
  region: "eu-west-2",
});

const dynamoDBSessionStore = new DynamoDBStore({
  client: dynamodb,
  table: SESSION_TABLE_NAME,
});

const sessionConfig = {
  cookieName: "service_session",
  secret: SESSION_SECRET,
  cookieOptions: { maxAge: SESSION_TTL },
  ...(SESSION_TABLE_NAME && { sessionStore: dynamoDBSessionStore }),
};

const { app, router } = await appSetup({
  config: { APP_ROOT: import.meta.dirname },
  port: false, /// Disabling the bootstrap starting the server.
  session: sessionConfig,
  helmet: getHelmetConfig(),
  redis: SESSION_TABLE_NAME ? false : getRedisConfig(),
  urls: {
    public: "/public",
  },
  publicDirs: ["../dist/public"],
  views: [
    fileURLToPath(
      import.meta.resolve(
        "@govuk-one-login/di-ipv-cri-common-express/components"
      )
    ),
    path.resolve("node_modules/@govuk-one-login/"),
    "views",
  ],
  translation: {
    allowedLangs: ["en", "cy"],
    fallbackLang: ["en"],
  },
  middlewareSetupFn: (app) => {
    frontendVitalSignsInitFromApp(app, {
      interval: 60000,
      logLevel: "info",
      metrics: [
        "requestsPerSecond",
        "avgResponseTime",
        "maxConcurrentConnections",
        "eventLoopDelay",
        "eventLoopUtilization",
      ],
      staticPaths: [
        /^\/assets\/.*/,
        "/ga4-assets",
        "/javascript",
        "/javascripts",
        "/images",
        "/stylesheets",
      ],
    });
    app.use(setProtocolHeader);
  },
  overloadProtection: OVERLOAD_PROTECTION,
  dev: true,
});

app.set("view engine", "njk");

setI18n({
  router,
  config: {
    secure: true,
    cookieDomain: APP.FRONTEND_DOMAIN,
  },
});
// Common express relies on 0/1 strings
frontendUiSettings.setLanguageToggle({ app, showLanguageToggle: true });

frontendUiSettings.setDeviceIntelligence({
  app,
  deviceIntelligenceEnabled: true,
  deviceIntelligenceDomain: APP.DEVICE_INTELLIGENCE_DOMAIN,
});

setAPIConfig({
  app,
  baseUrl: API.BASE_URL,
  sessionPath: API.PATHS.SESSION,
  authorizationPath: API.PATHS.AUTHORIZATION,
});

setOAuthPaths({ app, entryPointPath: APP.PATHS.KBV });

frontendUiSettings.setGTM({
  app,
  analyticsCookieDomain: APP.FRONTEND_DOMAIN,
  ga4Enabled: true,
  ga4ContainerId: APP.GTM.GA4_CONTAINER_ID,
  analyticsDataSensitive: false,
  ga4PageViewEnabled: true,
  ga4FormResponseEnabled: true,
  ga4FormErrorEnabled: true,
  ga4FormChangeEnabled: true,
  ga4NavigationEnabled: true,
  ga4SelectContentEnabled: true,
});

router.use(frontendUiLocals.getGTM);
router.use(frontendUiLocals.getLanguageToggle);
router.use(frontendUiMiddlewareIdentityBypass);

// hmpo-components previously installed the `ctx` nunjucks render-context
// accessor and the recursiveRender translate wrapper on res.locals via its
// locals middleware. With hmpo-components removed, frontend-ui provides a
// functionally identical replacement that must be wired up explicitly so the
// form/text/submit macros (which call ctx(...)) continue to render.
router.use(localsMiddleware(app, app.get("nunjucks")));
router.use(frontendUiLocals.getDeviceIntelligence);
router.use(setScenarioHeader);
router.use(customFetchMiddleware);

router.use("/oauth2", oauth2Router);

router.use("/kbv", kbvRouter);

router.use("^/$", (req, res) => {
  res.render("index");
});

router.use(redirectAsErrorToCallback);

/* Server configuration */
const server = app.listen(PORT);

// AWS recommends the keep-alive duration of the target is longer than the idle timeout value of the load balancer (default 60s)
// to prevent possible 502 errors where the target connection has already been closed
// https://docs.aws.amazon.com/elasticloadbalancing/latest/application/load-balancer-troubleshooting.html#http-502-issues
server.keepAliveTimeout = 65000;

// Handles graceful shutdown of the NODE service, so that if the container is killed by a SIGTERM, it finishes processing existing connections before the server shuts down.
process.on("SIGTERM", () => {
  console.log("SIGTERM signal received: closing HTTP server");
  server.close((err) => {
    if (err) {
      console.log(
        `Error while calling server.close() occurred: ${err.message}`
      );
    } else {
      console.log("HTTP server closed");
    }

    process.exit(0);
  });
});
