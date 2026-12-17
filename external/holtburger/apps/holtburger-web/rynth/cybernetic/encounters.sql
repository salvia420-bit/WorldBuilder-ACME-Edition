-- Optional ACE world export for estimating outdoor travel risk. No shard data.
START TRANSACTION READ ONLY;
SELECT 'generator', g.object_Id, g.weenie_Class_Id, g.probability,
       g.init_Create, g.max_Create, g.where_Create, COALESCE(w.type, 0)
FROM weenie_properties_generator g
LEFT JOIN weenie w ON w.class_Id = g.weenie_Class_Id
WHERE g.object_Id IN (SELECT weenie_Class_Id FROM encounter)
ORDER BY g.object_Id, g.id;
SELECT 'point', landblock, cell_X, cell_Y, weenie_Class_Id FROM encounter;
ROLLBACK;
SELECT 'end';
