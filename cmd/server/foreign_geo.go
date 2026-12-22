package main

import "github.com/meshcore-analyzer/geofilter"

// One cache across list pages, searches and details. Node rows come
// directly from SQLite, so compare the actual position on every lookup
// instead of waiting for the packet store's next refresh.
func (s *Server) foreignCache() *geofilter.ForeignCache {
	s.cfgMu.RLock()
	cache := s.foreignNodes
	s.cfgMu.RUnlock()
	if cache != nil {
		return cache
	}
	idx := s.dagiIndex()
	s.cfgMu.Lock()
	defer s.cfgMu.Unlock()
	if s.foreignNodes == nil {
		var rule geofilter.ForeignRule
		if idx != nil {
			rule.DAGI = idx.isForeign
		}
		if s.cfg != nil {
			rule.Filter = s.cfg.GeoFilter
			if area, ok := s.cfg.Areas[s.cfg.HomeArea]; s.cfg.HomeArea != "" && ok {
				rule.Home = &geofilter.Config{Polygon: area.Polygon, LatMin: area.LatMin, LatMax: area.LatMax, LonMin: area.LonMin, LonMax: area.LonMax}
			}
		}
		s.foreignNodes = geofilter.NewForeignCache(rule)
	}
	return s.foreignNodes
}

// Enrich only the existing wire row, before any position estimates.
func addForeignGeo(cache *geofilter.ForeignCache, node jsonObject) {
	key, _ := node["public_key"].(string)
	lat, _ := node["lat"].(float64)
	lon, _ := node["lon"].(float64)
	flag, _ := node["foreign"].(bool)
	result := cache.Lookup(key, lat, lon, flag)
	node["foreign_geo"], node["foreign_source"] = result.Foreign, result.Source
}
