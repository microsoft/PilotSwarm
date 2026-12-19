import React from "react";

/**
 * Source view for an HTML artifact — highlighted, and fetched in full rather
 * than reusing the 200k-truncated preview text, so toggling Rendered→Source
 * does not silently lose two thirds of a large document.
 */
export function HtmlArtifactSourcePanel({ controller, sessionId, filename, theme, notice = null, SourceText }) {
    const [text, setText] = React.useState(null);
    const [error, setError] = React.useState(null);
    React.useEffect(() => {
        setText(null);
        setError(null);
        const downloadResponse = controller?.transport?.api?.downloadArtifactResponse;
        if (typeof downloadResponse !== "function" || !sessionId || !filename) {
            setError("artifact download unavailable");
            return undefined;
        }
        let cancelled = false;
        downloadResponse.call(controller.transport.api, sessionId, filename)
            .then(async (response) => {
                if (!response?.ok) throw new Error(`download failed (${response?.status})`);
                return response.text();
            })
            .then((value) => { if (!cancelled) setText(value); })
            .catch((err) => { if (!cancelled) setError(err?.message || String(err)); });
        return () => { cancelled = true; };
    }, [controller, sessionId, filename]);

    if (error) {
        return React.createElement("div", { className: "ps-html-preview-status" },
            React.createElement("p", null, `Could not load source: ${error}`));
    }
    if (text == null) {
        return React.createElement("div", { className: "ps-html-preview-status" },
            React.createElement("p", null, "Loading source…"));
    }
    return React.createElement(SourceText, { text, theme, notice });
}
