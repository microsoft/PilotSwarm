import React from "react";
import { createRoot } from "react-dom/client";
import { DEFAULT_THEME_ID } from "pilotswarm/ui-core";
import { applyDocumentTheme } from "pilotswarm/ui-react";
import App from "./App.jsx";
import "./index.css";

// The loading and sign-in screens render before the profile is available.
applyDocumentTheme(DEFAULT_THEME_ID);
const rootElement = document.getElementById("root");
createRoot(rootElement).render(
    React.createElement(React.StrictMode, null,
        React.createElement(App)),
);
