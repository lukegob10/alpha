import { mermaidSvgDataUri, prepareMermaidSvg } from "../mermaidSvg"

describe("Mermaid SVG preparation", () => {
	describe("fitting the preview to the drawing", () => {
		const getBBox = vi.fn<SVGSVGElement["getBBox"]>()
		const original = Object.getOwnPropertyDescriptor(SVGSVGElement.prototype, "getBBox")

		beforeEach(() => {
			Object.defineProperty(SVGSVGElement.prototype, "getBBox", { configurable: true, value: getBBox })
		})

		afterEach(() => {
			getBBox.mockReset()
			if (original) Object.defineProperty(SVGSVGElement.prototype, "getBBox", original)
			else Reflect.deleteProperty(SVGSVGElement.prototype, "getBBox")
		})

		it("crops an offset drawing and its background to the same frame", () => {
			getBBox.mockImplementation(function (this: SVGSVGElement) {
				expect(this.isConnected).toBe(true)
				expect(this.querySelector('[aria-hidden="true"]')).toBeNull()
				return new DOMRect(-90, 70, 240, 54)
			})
			const children = document.body.childElementCount
			const diagram = prepareMermaidSvg(
				'<svg viewBox="-1000 -1000 2400 2100"><g transform="translate(-90 70)"><rect width="240" height="54"/></g></svg>',
				"#fff",
			)
			const svg = new DOMParser().parseFromString(diagram.svg, "image/svg+xml").documentElement
			expect(diagram).toMatchObject({ width: 272, height: 86 })
			expect(svg.getAttribute("viewBox")).toBe("-106 54 272 86")
			expect(svg.getAttribute("width")).toBe("272")
			expect(svg.getAttribute("height")).toBe("86")
			const background = svg.querySelector('rect[fill="#fff"]')
			expect(["x", "y", "width", "height"].map((key) => background?.getAttribute(key))).toEqual([
				"-106",
				"54",
				"272",
				"86",
			])
			expect(document.body.childElementCount).toBe(children)
		})

		it.each([
			[3000, 100],
			[100, 3000],
		])("preserves an already tight %i by %i diagram at its natural scale", (width, height) => {
			getBBox.mockReturnValue(new DOMRect(8, 8, width - 16, height - 16))
			const diagram = prepareMermaidSvg(`<svg viewBox="0 0 ${width} ${height}"><g/></svg>`)
			expect(diagram).toMatchObject({ width, height })
		})

		it("leaves room for a thick node outline when the browser measures only its fill", () => {
			getBBox.mockReturnValue(new DOMRect(200, 200, 100, 70))
			const diagram = prepareMermaidSvg(
				'<svg viewBox="0 0 600 600"><rect x="200" y="200" width="100" height="70" style="stroke:black;stroke-width:64px"/></svg>',
			)
			expect(diagram.width).toBeGreaterThanOrEqual(164)
			expect(diagram.height).toBeGreaterThanOrEqual(134)
			expect(diagram.width).toBeLessThan(600)
		})

		it("preserves a viewport that positions its artwork using percentages", () => {
			getBBox.mockImplementation(function (this: SVGSVGElement) {
				const width = Number(this.getAttribute("viewBox")?.split(" ")[2])
				return new DOMRect(width / 2, 20, 50, 30)
			})
			const diagram = prepareMermaidSvg(
				'<svg viewBox="0 0 1000 200"><rect x="50%" y="20" width="50" height="30"/></svg>',
			)
			expect(diagram).toMatchObject({ width: 1000, height: 200 })
			expect(diagram.svg).toContain('viewBox="0 0 1000 200"')
		})

		it("keeps the declared viewport when the webview cannot measure the drawing", () => {
			getBBox.mockImplementation(() => {
				throw new DOMException("Layout unavailable", "InvalidStateError")
			})
			const children = document.body.childElementCount
			expect(prepareMermaidSvg('<svg viewBox="-10 -20 80 40"><text>Label</text></svg>')).toMatchObject({
				width: 80,
				height: 40,
			})
			expect(document.body.childElementCount).toBe(children)
		})
	})

	it("preserves a comma-separated viewBox, HTML labels, and background at the original origin", () => {
		const diagram = prepareMermaidSvg(
			'<svg width="100%" viewBox="-10,-20,1200,600"><foreignObject><div>Revenue £</div></foreignObject></svg>',
			"#ffffff",
		)
		expect(diagram).toMatchObject({ width: 1200, height: 600 })
		const document = new DOMParser().parseFromString(diagram.svg, "image/svg+xml")
		expect(document.querySelector("parsererror")).toBeNull()
		expect(document.querySelector("rect")?.getAttribute("x")).toBe("-10")
		expect(document.querySelector("rect")?.getAttribute("y")).toBe("-20")
		expect(document.querySelector("rect")?.getAttribute("fill")).toBe("#ffffff")
		expect(document.querySelector("div")?.namespaceURI).toBe("http://www.w3.org/1999/xhtml")
	})

	it("encodes a large Unicode diagram without a spread-argument overflow", () => {
		const markup = `<svg><text>${"Revenue £ → résumé 📊".repeat(10_000)}</text></svg>`
		const uri = mermaidSvgDataUri(markup)
		const bytes = Uint8Array.from(atob(uri.split(",")[1]!), (character) => character.charCodeAt(0))
		expect(new TextDecoder().decode(bytes)).toBe(markup)
	})
})
