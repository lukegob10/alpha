export interface MermaidDiagram {
	svg: string
	width: number
	height: number
}

function viewBoxAttribute({ x, y, width, height }: DOMRect): string {
	return `${x} ${y} ${width} ${height}`
}

function fitDiagramViewport(container: HTMLElement, svg: SVGSVGElement, viewport: DOMRect): DOMRect {
	if (!svg.getBBox) return viewport

	// HTML labels need layout. Measure before adding the full-size theme background.
	container.style.cssText = "position: fixed; inset: 0; contain: strict; visibility: hidden; pointer-events: none"
	document.body.append(container)
	try {
		const paint = { stroke: true, markers: true }
		const drawing = svg.getBBox(paint)
		if (drawing.width === 0 && drawing.height === 0) return viewport

		let padding = 16
		const drawingRight = drawing.x + drawing.width
		const drawingBottom = drawing.y + drawing.height
		const largestMargin = Math.max(
			drawing.x - viewport.left,
			drawing.y - viewport.top,
			viewport.right - drawingRight,
			viewport.bottom - drawingBottom,
		)
		if (largestMargin <= padding) return viewport

		// Chromium can report fill bounds alone, even when stroke bounds are requested.
		for (const shape of svg.querySelectorAll("path, rect, circle, ellipse, polygon, polyline, line, text, use")) {
			const style = getComputedStyle(shape)
			const strokeWidth = Number.parseFloat(style.strokeWidth)
			if (style.stroke !== "none" && strokeWidth > padding) padding = strokeWidth
		}
		const left = Math.max(viewport.left, drawing.x - padding)
		const top = Math.max(viewport.top, drawing.y - padding)
		const right = Math.min(viewport.right, drawingRight + padding)
		const bottom = Math.min(viewport.bottom, drawingBottom + padding)
		if (!(right > left && bottom > top)) return viewport

		const fitted = new DOMRect(left, top, right - left, bottom - top)
		svg.setAttribute("viewBox", viewBoxAttribute(fitted))
		// Percentage-based artwork can move when its coordinate system changes.
		const after = svg.getBBox(paint)
		const moved = Math.max(
			Math.abs(after.x - drawing.x),
			Math.abs(after.y - drawing.y),
			Math.abs(after.width - drawing.width),
			Math.abs(after.height - drawing.height),
		)
		return moved <= 1 ? fitted : viewport
	} catch (error) {
		if (error instanceof DOMException && error.name === "InvalidStateError") return viewport
		throw error
	} finally {
		container.remove()
	}
}

/** Keep natural SVG units at 100% zoom and trim unused space from the diagram's outer edges. */
export function prepareMermaidSvg(markup: string, background?: string): MermaidDiagram {
	const container = document.createElement("div")
	container.innerHTML = markup
	const svg = container.querySelector("svg")
	if (!svg) throw new Error("Mermaid did not produce an SVG diagram")

	const viewBox = svg
		.getAttribute("viewBox")
		?.trim()
		.split(/[\s,]+/)
		.map(Number)
	const hasViewBox = viewBox?.length === 4 && viewBox.every(Number.isFinite) && viewBox[2]! > 0 && viewBox[3]! > 0
	const dimension = (name: "width" | "height", fallback: number) => {
		const attribute = svg.getAttribute(name) ?? ""
		const value = /^\d+(?:\.\d+)?(?:px)?$/.test(attribute) ? Number.parseFloat(attribute) : Number.NaN
		return Number.isFinite(value) && value > 0 ? value : fallback
	}
	const viewport = new DOMRect(
		hasViewBox ? viewBox[0] : 0,
		hasViewBox ? viewBox[1] : 0,
		hasViewBox ? viewBox[2] : dimension("width", 300),
		hasViewBox ? viewBox[3] : dimension("height", 150),
	)
	const fitted = fitDiagramViewport(container, svg, viewport)
	const { x, y, width, height } = fitted
	svg.setAttribute("viewBox", viewBoxAttribute(fitted))
	svg.setAttribute("width", String(width))
	svg.setAttribute("height", String(height))
	svg.style.width = `${width}px`
	svg.style.height = `${height}px`
	svg.style.maxWidth = "none"
	if (background) {
		const rect = document.createElementNS("http://www.w3.org/2000/svg", "rect")
		rect.setAttribute("x", String(x))
		rect.setAttribute("y", String(y))
		rect.setAttribute("width", String(width))
		rect.setAttribute("height", String(height))
		rect.setAttribute("fill", background)
		rect.setAttribute("aria-hidden", "true")
		svg.prepend(rect)
	}
	return { svg: new XMLSerializer().serializeToString(svg), width, height }
}

export function mermaidSvgDataUri(markup: string): string {
	const bytes = new TextEncoder().encode(markup)
	let binary = ""
	for (let offset = 0; offset < bytes.length; offset += 8192) {
		binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192))
	}
	return `data:image/svg+xml;base64,${btoa(binary)}`
}
