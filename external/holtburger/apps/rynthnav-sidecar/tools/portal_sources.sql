-- Run against ace_world. Output columns are consumed by enrich_portals.py.
-- Position type 2 is the destination. Only match outdoor links on both ends.
SELECT l.obj_Cell_Id, l.origin_X, l.origin_Y, l.origin_Z,
       p.obj_Cell_Id, p.origin_X, p.origin_Y, s.value,
       IFNULL(m.value, 0), IFNULL(mx.value, 0), IFNULL(b.value, 1)
FROM landblock_instance l
JOIN weenie w ON w.class_Id = l.weenie_Class_Id AND w.type = 7
JOIN weenie_properties_position p ON p.object_id = w.class_Id AND p.position_Type = 2
JOIN weenie_properties_string s ON s.object_id = w.class_Id AND s.type = 1
LEFT JOIN weenie_properties_int m ON m.object_id = w.class_Id AND m.type = 86
LEFT JOIN weenie_properties_int mx ON mx.object_id = w.class_Id AND mx.type = 87
LEFT JOIN weenie_properties_int b ON b.object_id = w.class_Id AND b.type = 111
WHERE (l.obj_Cell_Id & 65535) < 256 AND (p.obj_Cell_Id & 65535) < 256
ORDER BY l.guid;
