-- Optional ACE world export for estimating outdoor travel risk. No shard data.
START TRANSACTION READ ONLY;
SELECT 'generator', g.object_Id, g.weenie_Class_Id, g.probability,
       g.init_Create, g.max_Create, g.where_Create, COALESCE(w.type, 0)
FROM weenie_properties_generator g
LEFT JOIN weenie w ON w.class_Id = g.weenie_Class_Id
WHERE g.object_Id IN (SELECT weenie_Class_Id FROM encounter)
ORDER BY g.object_Id, g.id;
SELECT 'point', landblock, cell_X, cell_Y, weenie_Class_Id FROM encounter;
-- Door.OnCollideObject checks AiOptions. Keep explicit awareness ranges
-- for aggressive creatures with a level to check against ACC.
SELECT 'opener', w.class_Id, lvl.value, sight.value
FROM weenie w
JOIN weenie_properties_int ai ON w.class_Id=ai.object_Id AND ai.type=140
JOIN weenie_properties_int lvl ON w.class_Id=lvl.object_Id AND lvl.type=25
JOIN weenie_properties_float sight ON w.class_Id=sight.object_Id AND sight.type=31
LEFT JOIN weenie_properties_int tolerance ON w.class_Id=tolerance.object_Id AND tolerance.type=67
WHERE w.type=10 AND ai.value=1 AND COALESCE(tolerance.value,0)=0
  AND lvl.value>0 AND sight.value>0;
ROLLBACK;
SELECT 'end';
