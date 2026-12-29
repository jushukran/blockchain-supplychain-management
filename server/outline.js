'use strict';

const { feature } = require('topojson-client');

// Country outlines from Natural Earth, served from here so that no map company learns which farms are being looked at.
const loaded = {};

// The balance point of a ring, by the shoelace formula.
function middleOf(line) {
    let [area, cx, cy] = [0, 0, 0];
    for (let i = 0; i < line.length - 1; i += 1) {
        const cross = line[i][0] * line[i + 1][1] - line[i + 1][0] * line[i][1];
        area += cross;
        cx += (line[i][0] + line[i + 1][0]) * cross;
        cy += (line[i][1] + line[i + 1][1]) * cross;
    }
    return area ? [cx / (3 * area), cy / (3 * area)] : line[0];
}
function rings(detail) {
    if (!loaded[detail]) {
        const world = detail === '50m' ? require('world-atlas/countries-50m.json') : require('world-atlas/countries-110m.json');
        loaded[detail] = feature(world, world.objects.countries).features.flatMap(({ geometry, properties }) => {
            if (!geometry) return [];
            const parts = (geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates).map((polygon) => {
                const line = polygon[0].map(([x, y]) => [Math.round(x * 100) / 100, Math.round(y * 100) / 100]);
                const xs = line.map((p) => p[0]);
                const ys = line.map((p) => p[1]);
                return { line, west: Math.min(...xs), east: Math.max(...xs), south: Math.min(...ys), north: Math.max(...ys) };
            });
            // One name per country, on its biggest piece.
            const size = (r) => (r.east - r.west) * (r.north - r.south);
            const main = parts.reduce((a, b) => (size(b) > size(a) ? b : a));
            Object.assign(main, { name: properties.name, label: middleOf(main.line) });
            return parts;
        });
    }
    return loaded[detail];
}

const outline = ({ west, south, east, north }) => rings(east - west > 40 || north - south > 40 ? '110m' : '50m')
    .filter((r) => r.west <= east && r.east >= west && r.south <= north && r.north >= south).map(({ line, name, label }) => ({ line, name, label }));

module.exports = { outline };
