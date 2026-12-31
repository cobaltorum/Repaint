-- CreateIndex
CREATE UNIQUE INDEX "ErasureRequest_user_id_key" ON "ErasureRequest"("user_id") WHERE (status = 'Pending');
